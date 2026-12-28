import { dependencyInputOf, dependencyInputKey as sharedDependencyInputKey } from "@shared/task-bulk.ts";
// The dispatch form's working copy of a task, and the two translations between it and
// a stored `Task`: seeding the form from a row, and turning the form back into a PATCH.
//
// Out of the component because both translations are where a shelved task can silently
// lose an edit, and neither needs a DOM to be wrong. The rule they exist to enforce:
// **the form writes what the operator changed, and nothing else.** A modal that posts
// every field posts the values it was seeded with too - so a priority set on the board's
// card while this form sat open (or closed, half-written) is reverted by a save that
// never meant to touch it. The API takes a patch for exactly this reason: an omitted key
// means "leave it alone" (see `UpdateTaskSchema`).

import type { AdvisorChoice, Task, TaskKind, AgentType, TaskPriority, ThinkingLevel } from "@shared/types.ts";
import type { TaskDependencyInput, UpdateTask } from "@shared/protocol.ts";
import { stackStartEdge } from "@shared/stacking.ts";
import { isGrillFirstTaskKind, normalizeLabels, taskKindPersonaRefusal } from "@shared/task.ts";
import type { PendingAttachment } from "../components/ImageDrop.tsx";

/**
 * The form fields a dispatch carries. Held by `DispatchLayer` (not the modal) so
 * an accidental close - Escape, backdrop click, Cancel, or the ✕ - keeps a
 * half-written task around; the draft is wiped only once it's actually
 * dispatched or shelved, or when the footer's Clear discards it on purpose
 * (see `freshDispatchDraft`).
 */
export type DispatchDraft = {
  /** On a fresh dispatch, seeded from the last one's repo - see `lib/lastRepo.ts`. */
  repoRoot: string;
  /**
   * SECONDARY repos attached beyond `repoRoot`, in the order they were added, which is the
   * order they are provisioned and persisted in. Empty for the single-repo tasks that are
   * nearly all of them, never carried into a later fresh draft, and only ever non-empty for
   * a harness that can be granted write access outside its cwd.
   */
  extraRepoRoots: string[];
  intent: string;
  title: string;
  kind: TaskKind;
  agent: AgentType;
  /**
   * Whether `agent` is a choice somebody MADE, rather than one the form resolved for them.
   *
   * On the draft and not in a ref inside the modal, because it has to survive exactly what
   * the agent beside it survives. Closing the dispatch surface is neither Clear nor a submit:
   * the draft is kept and reopening resumes it, and a ref dies with the unmount - so a
   * resumed Codex read as "nobody has chosen" and the kind-follows-agent effect put the
   * kind's harness back over a decision the operator had already made and could still see.
   */
  agentPinned: boolean;
  /** Unset by default - "" is the empty option, which posts as null. */
  priority: TaskPriority | "";
  /**
   * Labels as the RAW comma-separated text, not the parsed array. Keeping the string
   * is what lets a half-typed "bug, perf" survive a close/reopen with the trailing
   * comma intact; parsing on every keystroke would eat the separator as you type it.
   */
  labels: string;
  /**
   * Model override, or "" to follow the configured default for `agent`. Empty is
   * stored rather than the resolved default so the choice stays a deferral: the
   * daemon reads the default when it launches, which is what a shelved task needs.
   */
  model: string;
  /** Effort override, or "" to follow the configured default for `agent`. */
  effort: ThinkingLevel | "";
  /**
   * An advisor pin the task was saved with before the advisor moved to Settings -> Harnesses,
   * or "". Never chosen on the form: it is seeded from the task, and the form's "Use Settings"
   * action sets it back to "", which an update sends as `null`. A new dispatch never sends it.
   */
  advisorModel: AdvisorChoice | "";
  /**
   * The Library Persona the agent launches with, or "" for none. Kept while a kind that
   * cannot carry one is selected, so switching back restores it, and never sent for such a
   * kind (`draftPersonaId`).
   */
  personaId: string;
  /**
   * The call sign as typed, or "" for none: a short name the operator says to address the
   * session by voice. Raw text, so a half-typed name with its trailing space survives a
   * close/reopen; `draftCallSign` is what is sent.
   */
  callSign: string;
  /**
   * After-work Workflow choice. Undefined follows the task kind's dispatch default on a fresh
   * task, null explicitly opts out, and an id selects that published Workflow.
   */
  workflowId: string | null | undefined;
  /** Optional work stream membership (`null` = Default). */
  workStreamId: string | null;
  /** UI hint: true while `workStreamId` was preselected from the active Fleet filter. */
  workStreamSeeded?: boolean;
  /** True when the operator explicitly chose or reset to Default so reopening preserves that choice. */
  workStreamExplicitDefault?: boolean;
  planStorage?: "repository" | "local" | null;
  /**
   * Grill me first. Undefined follows the kind's default on Settings -> Tasks (the daemon pins
   * it at creation); a boolean is the operator's choice on this form.
   */
  grillFirst: boolean | undefined;
  /** Whether Foreman's backlog autopilot may schedule the shelved task. */
  enabled: boolean;
  /** Selected prerequisite ids; the daemon resolves them to durable dependency edges. */
  dependencies: TaskDependencyInput[];
  /** Images dropped on the task box; sent as paths appended to the intent. */
  attachments: PendingAttachment[];
  /** A native voice write follows this draft across close and reopen. */
  voiceWrite?: { claim: string; status: "pending" | "unknown" };
};

export const EMPTY_DISPATCH_DRAFT: DispatchDraft = {
  repoRoot: "",
  extraRepoRoots: [],
  intent: "",
  title: "",
  kind: "ship",
  /**
   * A PLACEHOLDER, not the answer. The real seed is this kind's configured agent, which
   * lives in a config the browser has not fetched when this constant is read - so the form
   * opens on it and moves to the kind default the moment the defaults land (see the
   * kind-follows-agent effect in `DispatchModal`). It matches `INHERITED_TASK_AGENT`, which
   * is what an unconfigured installation resolves to, so nothing moves on the common path.
   */
  agent: "claude",
  agentPinned: false,
  priority: "",
  labels: "",
  model: "",
  effort: "",
  advisorModel: "",
  personaId: "",
  callSign: "",
  workflowId: undefined,
  workStreamId: null,
  grillFirst: undefined,
  enabled: true,
  dependencies: [],
  attachments: [],
};

/**
 * Split the labels field's raw text into the array the API takes.
 *
 * Splits on commas AND newlines so a list pasted from anywhere works, then hands the
 * pieces to the SHARED cleaner rather than trimming here - the server runs the same
 * function inside `DispatchSchema`, so what the chips preview is exactly what gets
 * stored. Doing it twice is the point: this one is for the preview, that one is the
 * guarantee.
 */
export function parseLabelInput(raw: string): string[] {
  return normalizeLabels(raw.split(/[,\n]/));
}

/** New labels need a spoken label request and a corresponding whole phrase.
 * Keep earlier labels unless the speaker asked to remove or replace them. */
export function voiceLabelInput(current: string, proposed: string, speech: string): string | undefined {
  const request = /\b(?:labels?|tags?)\b([\s\S]*)/iu.exec(speech);
  if (!request) return;
  const words = (text: string) => " " + text.toLowerCase().replace(/[^\p{L}\p{N}_-]+/gu, " ").trim() + " ";
  const spoken = words(request[1]!);
  const next = parseLabelInput(proposed);
  const existing = parseLabelInput(current);
  if (next.some(label => !existing.includes(label) &&
    (!words(label).trim() || !spoken.includes(words(label))))) return;
  // Bind destructive verbs to the label noun. "Label it auth and remove
  // dead code" describes a task, not a request to discard earlier labels.
  const prefix = speech.slice(0, request.index).trimEnd();
  if (/\b(?:clear|replace|change|remove|delete|only)(?:\s+(?:the|all|existing|current))*$/iu.test(prefix) ||
      /^\s+(?:it\s+)?(?:only|instead)\b/iu.test(request[1]!)) return next.join(", ");
  const removal = /\b(?:remove|delete)\s+(?:the\s+)?([^,.!?]+)$/iu.exec(prefix);
  if (removal && existing.some(label => words(label) === words(removal[1]!))) {
    return existing.filter(label => words(label) !== words(removal[1]!)).join(", ");
  }
  if (!next.length) return;
  return parseLabelInput([...existing, ...next].join(", ")).join(", ");
}

/** The Grill me first pin a task holds, as the form reads it: none on a kind that lacks it. */
function grillFirstPin(task: Task): boolean | undefined {
  return isGrillFirstTaskKind(task.kind) ? task.grillFirst ?? false : undefined;
}

/**
 * The same form, seeded from a task already sitting in the backlog.
 *
 * Attachments start empty rather than being reconstructed: an image attached earlier
 * is already IN the intent, as the path `withAttachments` appended, so the text box
 * carries it and there is nothing to restore. Anything dropped now appends to that
 * same tail on save.
 */
/** The Persona this draft would launch with, or null: none chosen, or a kind that cannot carry one. */
export function draftPersonaId(draft: Pick<DispatchDraft, "kind" | "personaId">): string | null {
  return draft.personaId && !taskKindPersonaRefusal(draft.kind) ? draft.personaId : null;
}

/** The call sign this draft would save, or null for none: trimmed, whitespace collapsed. */
export function draftCallSign(draft: Pick<DispatchDraft, "callSign">): string | null {
  return draft.callSign.trim().replace(/\s+/g, " ") || null;
}

export function draftFromTask(t: Task): DispatchDraft {
  return {
    repoRoot: t.repoRoot,
    extraRepoRoots: t.extraRepos.map((entry) => entry.repoRoot),
    intent: t.intent,
    title: t.title,
    kind: t.kind,
    agent: t.agent,
    // A shelved task's agent was resolved when it was filed and is an ordinary pin now, so
    // the editor must never re-resolve it. The `editing` guard says this too; saying it on
    // the draft as well keeps the flag meaningful for anything that reads a draft alone.
    agentPinned: true,
    // "" is the form's empty option, which is how an unset priority round-trips: a task
    // reopened and saved unchanged must not acquire one.
    priority: t.priority ?? "",
    labels: t.labels.join(", "),
    // Stored nulls are deferrals, and read back as the same empty options they were
    // picked from - so reopening a shelved task shows "Default", not overrides it never chose.
    model: t.model ?? "",
    effort: t.effort ?? "",
    advisorModel: t.advisorModel ?? "",
    personaId: t.personaId ?? "",
    callSign: t.callSign ?? "",
    workflowId: t.workflowId,
    workStreamId: t.workStreamId ?? null,
    planStorage: t.kind === "plan" ? t.planPolicy?.storage ?? "repository" : undefined,
    // A pin reads back as a choice; a kind without Grill me first has none, so switching the
    // editor to a kind with it shows that kind's Settings default until the box is touched.
    grillFirst: grillFirstPin(t),
    enabled: t.enabled,
    dependencies: t.dependencies.map(dependencyInputOf),
    attachments: [],
  };
}

/**
 * Field-by-field draft equality. A dispatch POST can resolve after the modal
 * instance that sent it is gone, so its resolve path hands back the draft it sent
 * and the owner compares: still the same draft means nothing newer to lose (see
 * onSubmitted).
 *
 * Also what decides whether a kept working copy is still good: comparing it against a
 * draft re-seeded from the stored row says whether the row has moved on underneath it.
 *
 * Attachments compare by identity rather than contents, because the question this
 * answers is "did the human add or drop an image since?" - and an upload landing
 * mid-flight rewrites the row without being an answer to it.
 */
export function draftsEqual(a: DispatchDraft, b: DispatchDraft): boolean {
  return (
    a.repoRoot === b.repoRoot &&
    // Order-sensitive, unlike the dependency comparison below: an entry's position is its
    // provisioning slot, so reordering the list is a real edit rather than a re-spelling.
    a.extraRepoRoots.length === b.extraRepoRoots.length &&
    a.extraRepoRoots.every((root, i) => root === b.extraRepoRoots[i]) &&
    a.intent === b.intent &&
    a.title === b.title &&
    a.kind === b.kind &&
    a.agent === b.agent &&
    a.priority === b.priority &&
    a.labels === b.labels &&
    a.model === b.model &&
    a.effort === b.effort &&
    a.advisorModel === b.advisorModel &&
    a.personaId === b.personaId &&
    a.callSign === b.callSign &&
    a.workflowId === b.workflowId &&
    a.workStreamId === b.workStreamId &&
    a.planStorage === b.planStorage &&
    a.grillFirst === b.grillFirst &&
    a.enabled === b.enabled &&
    dependencyInputsEqual(a.dependencies, b.dependencies) &&
    a.attachments.length === b.attachments.length &&
    a.attachments.every((att, i) => att.id === b.attachments[i]!.id)
  );
}

function dependencyInputKey(dependency: TaskDependencyInput): string {
  return sharedDependencyInputKey(dependency);
}

function dependencyInputsEqual(a: TaskDependencyInput[], b: TaskDependencyInput[]): boolean {
  if (a.length !== b.length) return false;
  // The same edges AND the same Stack / After merge choice on each: flipping a chip's mode
  // is an edit even though no edge was added or removed.
  const modeOf = (dependency: TaskDependencyInput): string =>
    dependency.type === "task" || dependency.type === "session" ? dependency.mode ?? "" : "";
  const bKeys = new Map(b.map((dependency) => [dependencyInputKey(dependency), modeOf(dependency)]));
  return a.every((dependency) => bKeys.get(dependencyInputKey(dependency)) === modeOf(dependency));
}

/** An unsaved edit can use the daemon's stack release only for the dependency choices it observed. */
export function draftStackStartEdge(
  task: Task,
  draft: Pick<DispatchDraft, "repoRoot" | "dependencies">,
  byId: ReadonlyMap<string, Task>,
) {
  if (task.status !== "backlog" || draft.repoRoot.trim() !== task.repoRoot) return null;
  if (!dependencyInputsEqual(draft.dependencies, task.dependencies.map(dependencyInputOf))) return null;
  return stackStartEdge(task, byId);
}

/**
 * What a save should send: the fields where the form disagrees with the task AS IT NOW
 * READS, and null when it agrees about everything.
 *
 * The comparison is against the live row rather than against whatever the form was
 * seeded with, which is what makes a concurrent edit survive: the operator retitles a
 * task while somebody else's triage sets its priority on the board, and the save carries
 * the title alone. Sending the whole form would carry the stale priority with it and
 * quietly undo the triage, with no error and nothing on screen to notice.
 *
 * Null rather than an empty object because the API refuses an empty patch (`UpdateTaskSchema`
 * has nothing to merge and says so) - and rightly: a form that changed nothing has
 * nothing to save, and its Save is a close.
 *
 * `intent` is passed in rather than read off the draft: what gets stored is the typed
 * text with any attachment paths appended, which only the modal can compose.
 *
 * `spokenNames` is the `voice` flag. The call sign is voice's field and is drawn only while voice
 * is on, so with it off the draft's call sign is not the operator's answer: the stored one is
 * kept, even when an edit was typed before voice was turned off. Off unless the caller says.
 */
export function taskUpdatePatch(task: Task, draft: DispatchDraft, intent: string, spokenNames = false): UpdateTask | null {
  const patch: UpdateTask = {};
  const repoRoot = draft.repoRoot.trim();
  if (repoRoot !== task.repoRoot) patch.repoRoot = repoRoot;
  // Named only when it actually changed: the key's presence is what makes a patch a
  // provisioning change (`isAnnotationOnlyUpdate` counts keys), so sending it unchanged
  // would get a priority edit refused on a task that has left the backlog.
  const storedExtraRepoRoots = task.extraRepos.map((entry) => entry.repoRoot);
  const extraRepoRoots = draft.extraRepoRoots.map((root) => root.trim()).filter(Boolean);
  if (
    extraRepoRoots.length !== storedExtraRepoRoots.length
    || extraRepoRoots.some((root, i) => root !== storedExtraRepoRoots[i])
  ) {
    patch.extraRepoRoots = extraRepoRoots;
  }
  if (intent !== task.intent) patch.intent = intent;
  // Empty is meaningful here and only here: it asks for a title to be derived again from
  // the intent as it now reads. A title equal to the stored one is simply not sent.
  const title = draft.title.trim();
  if (title !== task.title) patch.title = title;
  if (draft.kind !== task.kind) patch.kind = draft.kind;
  if (draft.agent !== task.agent) patch.agent = draft.agent;
  // "" is the empty option: no priority, which is a different answer from "low".
  const priority = draft.priority || null;
  if (priority !== task.priority) patch.priority = priority;
  // Compared parsed, not raw: a trailing comma or a repeated tag reads as a change to the
  // text box and as no change at all to the task, and the task is the one being saved.
  const labels = parseLabelInput(draft.labels);
  if (labels.length !== task.labels.length || labels.some((l, i) => l !== task.labels[i])) {
    patch.labels = labels;
  }
  // An explicit null takes an override back off a row that has one - the only way to say
  // "follow the harness default again" - so it cannot go through a truthiness check.
  const model = draft.model || null;
  if (model !== task.model) patch.model = model;
  const effort = draft.effort || null;
  if (effort !== task.effort) patch.effort = effort;
  // A pin can only be taken OFF now - the advisor is chosen on Settings -> Harnesses - so the
  // one change a draft can carry is a cleared legacy pin.
  if (task.advisorModel !== null && !draft.advisorModel) patch.advisorModel = null;
  // Null takes a Persona back off, which is also what a move to a kind that cannot carry one
  // sends: the field is disabled there, so the draft's value is not the operator's answer.
  const personaId = draftPersonaId(draft);
  if (personaId !== task.personaId) patch.personaId = personaId;
  // Null takes a call sign off. Compared trimmed, so a stray space is not an edit.
  const callSign = draftCallSign(draft);
  if (spokenNames && callSign !== (task.callSign ?? null)) patch.callSign = callSign;
  const becomesPlan = draft.kind === "plan" && task.kind !== "plan";
  if (draft.workflowId !== undefined && (becomesPlan || draft.workflowId !== task.workflowId)) {
    patch.workflowId = draft.workflowId;
  }
  if (draft.workStreamId !== (task.workStreamId ?? null)) {
    patch.workStreamId = draft.workStreamId;
  }
  if (
    draft.kind === "plan"
    && draft.planStorage !== undefined
    && (task.kind !== "plan" || draft.planStorage !== (task.planPolicy?.storage ?? "repository"))
  ) {
    patch.planStorage = draft.planStorage;
  }
  // Compared like every other field: a choice on the box is sent when it is not the pin the
  // task holds, and a kind without Grill me first holds none. Whatever the daemon does with an
  // omitted pin (`resolveGrillFirstPin`) is its business, not a rule restated here.
  if (isGrillFirstTaskKind(draft.kind) && draft.grillFirst !== undefined && draft.grillFirst !== grillFirstPin(task)) {
    patch.grillFirst = draft.grillFirst;
  }
  if (draft.enabled !== task.enabled) patch.enabled = draft.enabled;
  const storedDependencies: TaskDependencyInput[] = task.dependencies.map(dependencyInputOf);
  if (!dependencyInputsEqual(draft.dependencies, storedDependencies)) {
    patch.dependencies = draft.dependencies;
  }
  return Object.keys(patch).length > 0 ? patch : null;
}
