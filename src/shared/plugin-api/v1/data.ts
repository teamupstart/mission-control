import { z } from "zod";

/**
 * What a plugin can read: API version 1.
 *
 * These are copies in our own words, not `Session` or `Task`. Mission Control may rename or drop
 * a field of its own at any time, and a plugin written against this file keeps working. So nothing
 * here is imported from the rest of Mission Control, every object is strict, and the mapping lives
 * in one place (`src/web/ui-plugins/data.ts`).
 *
 * Until phase 6 of the plugin plan makes version 1 final, a name here may still change.
 */

const Text = z.string();
const Id = z.string().min(1);

/** `needs-you` covers every reason a session waits for the operator. `unknown` is a session Mission Control sees but cannot read. */
export const PLUGIN_SESSION_STATES = ["starting", "working", "idle", "needs-you", "stopping", "exited", "unknown"] as const;

export const PluginPullRequestSchema = z.strictObject({
  url: Text,
  number: z.number().int().nullable(),
  state: z.enum(["open", "merged", "closed"]).nullable(),
  checks: z.enum(["passing", "failing", "pending"]).nullable(),
});

export const PluginProjectSchema = z.strictObject({
  /** The repository's folder, which is the same for every session and task in it. */
  path: Text,
  name: Text,
});

export const PluginAgentSchema = z.strictObject({
  id: Text,
  /** What Mission Control calls it, such as "Claude Code". */
  name: Text,
});

export const PluginSessionSchema = z.strictObject({
  id: Id,
  name: Text,
  agent: PluginAgentSchema,
  state: z.enum(PLUGIN_SESSION_STATES),
  /** The state in the words the dashboard's own cards use, such as "needs an answer". */
  stateText: Text,
  paused: z.boolean(),
  /** What the agent says it is doing. */
  activity: Text.nullable(),
  /** What it is waiting for: the operator, or work running in the background. */
  waitingFor: Text.nullable(),
  /** What stops it, when it is somebody or something other than the operator. */
  blocker: z.strictObject({
    reason: Text,
    waitingOn: Text,
    resumeWhen: Text,
    url: Text.nullable(),
  }).nullable(),
  project: PluginProjectSchema.nullable(),
  branch: Text.nullable(),
  taskId: Id.nullable(),
  /** The session's own pull request first, then those in its task's other repositories. */
  pullRequests: z.array(PluginPullRequestSchema),
});

export const PLUGIN_TASK_STATUSES = ["backlog", "starting", "running", "sleeping", "done", "cancelled", "failed"] as const;

export const PluginTaskSchema = z.strictObject({
  id: Id,
  title: Text,
  instructions: Text,
  status: z.enum(PLUGIN_TASK_STATUSES),
  /** Place in the backlog, lowest first. Null when the task has none. */
  order: z.number().nullable(),
  project: PluginProjectSchema,
  agent: PluginAgentSchema,
  labels: z.array(Text),
  sessionId: Id.nullable(),
});

export const PLUGIN_RUN_STATUSES = ["running", "waiting", "blocked", "completed", "cancelled", "failed"] as const;

export const PluginWorkflowRunSchema = z.strictObject({
  id: Id,
  workflow: Text,
  /** Null once the session it reviewed is gone. */
  sessionId: Id.nullable(),
  /** The step it is on. */
  step: Text,
  status: z.enum(PLUGIN_RUN_STATUSES),
  /** Where it stands or how it ended, as a sentence. */
  result: Text,
});

export const PluginChoiceSchema = z.strictObject({
  id: Id,
  label: Text,
  detail: Text.nullable(),
  recommended: z.boolean(),
});

export const PluginQuestionPartSchema = z.strictObject({
  id: Id,
  text: Text,
  choices: z.array(PluginChoiceSchema),
  multiple: z.boolean(),
  /** Whether an answer in the operator's own words is accepted. */
  other: z.boolean(),
});

/**
 * One thing waiting for the operator. `question` and `approval` came from an agent and are
 * answered with a choice or text. `menu` is a prompt on an agent's own screen. `notice` is
 * anything else in the inbox that needs a person, such as a stopped workflow.
 */
export const PLUGIN_QUESTION_KINDS = ["question", "approval", "menu", "notice"] as const;

export const PluginQuestionSchema = z.strictObject({
  id: Id,
  kind: z.enum(PLUGIN_QUESTION_KINDS),
  sessionId: Id.nullable(),
  title: Text,
  /** The question's background, in Markdown. */
  text: Text,
  parts: z.array(PluginQuestionPartSchema),
  /** Epoch milliseconds, when known. */
  askedAt: z.number().nullable(),
});

export const PluginViewSchema = z.strictObject({
  skin: z.strictObject({
    id: Text,
    scheme: z.enum(["light", "dark"]),
    /** The skin's values by their names in this API, such as `text` and `panel`. */
    values: z.record(z.string().regex(/^[a-z][a-z-]*$/), Text),
  }),
  /** What is typed in the dashboard's search box. */
  search: Text,
  /** The screen of the plugin's own that this page is. Null for its background page. */
  screen: z.strictObject({ id: Id, kind: z.enum(["board", "session-view", "page"]), title: Text }).nullable(),
  /** The session open in the dashboard. For a conversation window, the one it is for. */
  session: Id.nullable(),
});

/**
 * Who wrote a turn. `you` is the operator, here or through Remote Control. `session` is another
 * session and `resident` a resident agent. `mission-control` covers what Mission Control itself
 * sent. `unknown` is a message whose sender could not be told.
 */
export const PLUGIN_TURN_AUTHORS = ["agent", "you", "foreman", "workflow", "session", "resident", "mission-control", "unknown"] as const;

export const PluginTurnSchema = z.strictObject({
  /** Different for every turn of one conversation. */
  id: Id,
  author: z.enum(PLUGIN_TURN_AUTHORS),
  /** Markdown. Empty when the turn only used tools. */
  text: Text,
  tools: z.array(z.strictObject({
    name: Text,
    /** What it was used on, such as a file or a command. */
    target: Text.nullable(),
    failed: z.boolean(),
  })),
  /** Epoch milliseconds, when known. */
  at: z.number().nullable(),
});

/** `reconnecting` keeps the turns already there. `unavailable` says why in `reason`. */
export const PLUGIN_CONVERSATION_STATES = ["loading", "live", "reconnecting", "unavailable"] as const;

const conversationFacts = {
  sessionId: Id,
  state: z.enum(PLUGIN_CONVERSATION_STATES),
  reason: Text.nullable(),
  /** The turn the agent is still writing. It joins `turns` when it is finished. */
  writing: PluginTurnSchema.nullable(),
  /** Whether there are turns before the first one here. */
  older: z.boolean(),
};
export const PluginConversationSchema = z.strictObject({ ...conversationFacts, turns: z.array(PluginTurnSchema) });

/** What changed in a followed conversation: its facts, and only the turns the page does not have. */
export const PluginConversationChangeSchema = z.strictObject({
  ...conversationFacts,
  /** Forget the turns from before. They are no longer the start or the middle of what there is. */
  reset: z.boolean(),
  before: z.array(PluginTurnSchema),
  after: z.array(PluginTurnSchema),
});

/** The kept-live collections, by their names in this API. */
export const PLUGIN_COLLECTIONS = {
  sessions: PluginSessionSchema,
  tasks: PluginTaskSchema,
  workflowRuns: PluginWorkflowRunSchema,
  questions: PluginQuestionSchema,
} as const;
export type PluginCollection = keyof typeof PLUGIN_COLLECTIONS;
export const PLUGIN_COLLECTION_NAMES = Object.keys(PLUGIN_COLLECTIONS) as PluginCollection[];

export const PluginDataSchema = z.strictObject({
  sessions: z.array(PluginSessionSchema),
  tasks: z.array(PluginTaskSchema),
  workflowRuns: z.array(PluginWorkflowRunSchema),
  questions: z.array(PluginQuestionSchema),
  view: PluginViewSchema,
});

export type PluginPullRequest = z.infer<typeof PluginPullRequestSchema>;
export type PluginProject = z.infer<typeof PluginProjectSchema>;
export type PluginSession = z.infer<typeof PluginSessionSchema>;
export type PluginTask = z.infer<typeof PluginTaskSchema>;
export type PluginWorkflowRun = z.infer<typeof PluginWorkflowRunSchema>;
export type PluginQuestion = z.infer<typeof PluginQuestionSchema>;
export type PluginQuestionPart = z.infer<typeof PluginQuestionPartSchema>;
export type PluginTurn = z.infer<typeof PluginTurnSchema>;
export type PluginConversation = z.infer<typeof PluginConversationSchema>;
export type PluginConversationChange = z.infer<typeof PluginConversationChangeSchema>;
export type PluginView = z.infer<typeof PluginViewSchema>;
export type PluginData = z.infer<typeof PluginDataSchema>;
