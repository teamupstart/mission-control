import type { DispatchIntent, HomeDispatchDraftSummary, HomeDispatchOptionsRequest, HomeDispatchOptionsResponse } from "@shared/home-dispatch.ts";
import type { TaskKind } from "@shared/types.ts";
import { DAEMON_DOWN_NOTICE, TOKEN_REFUSED_NOTICE } from "../core.ts";
import type { ModHost } from "../host.ts";
import { BACK, BACK_LABEL, askPages, askText, askTextWith, pagesOf } from "./dialogs.ts";
import { confirmDraft, createDraft, fetchOptions, updateDraft, type FlowSession, type Outcome } from "./routes.ts";

/**
 * The dispatch dialogs and the draft (spec 7.5, 7.6, 7.11). P11 owns this file.
 *
 * Who owns what. The daemon owns the dispatch pages (Start, Kind, After work, Repo: their questions,
 * options and order), the draft summary text and every refusal sentence; the mod shows those as
 * written and never reorders or rewords a daemon option, asks for a harness, or retries a refusal
 * with changes the person did not ask for. The mod owns its own dialogs: the Confirm dialog (Start now,
 * Save to backlog, Change something, Cancel, with the intent's choice first) and the two free-text
 * prompts it asks under Other (the task description, and a repository the daemon could not resolve).
 * The mod also owns Back, appended last to every dialog after the first (see `runSteps`); Esc never
 * means Back.
 * Home-dispatched tasks pass no runtime override anywhere (Focus guard 1): nothing here names one.
 */

/** What a flow did, and the one line the person (and, for the tool, the model) is told. */
export interface FlowResult {
  outcome: "started" | "backlog" | "cancelled" | "refused" | "waiting" | "pane";
  line: string;
  taskId?: string;
}

export const FLOW_OFF_NOTICE = "Mission Control headless mode is turned off.";
export const EXPIRED_NOTICE = "That dispatch has expired or is unknown. Run /mission-dispatch again.";
export const DESCRIBE_NOTICE = "Type what this task should do, then press Enter.";
export const DROP_HINT = "Press Enter again with nothing typed to drop this draft and start over.";
export const DROPPED_NOTICE = "Dropped the draft that was waiting for its description.";
/** Said, before the reason, when a drop the person asked for did not reach the daemon; the draft still waits. */
export const DROP_FAILED_NOTICE = "Could not drop the waiting draft, so it is still waiting. Press Enter again with nothing typed to retry.";
/** Said when the description was for a draft that has expired: the text starts a new dispatch instead. */
export const DRAFT_EXPIRED_RESTART_NOTICE = "That draft had expired, so this starts a new dispatch with what you typed.";
export const CANCELLED_LINE = "cancelled";
/** The one line shown when the pane cannot be placed (7.11); `command.ts` re-exports it. */
export const PANE_WIDER_NOTICE = "the pane will open when the window is wider";
export const CANCELLED_NOTICE = "Cancelled. Nothing was created.";
const DESCRIPTION_QUESTION = "What should this task do? Type it under Other.";
export const NEEDS_REPO_QUESTION = "Which repo is this for? Type a folder name or a path under Other.";

type FlowHost = Pick<ModHost, "ask" | "notice" | "toast" | "fetch" | "fillPrompt" | "paneOpen" | "paneState">;
type Failed = Extract<Outcome<unknown>, { ok: false }>;
type Refused = Extract<Outcome<unknown>, { ok: false; kind: "refused" }>;

export interface DispatchInput {
  /**
   * `first-message` asks the Start page first: it is the launcher's entry, and the bare
   * `/mission-dispatch` command uses it too. `command` (a brief, or a kind and its text) skips Start;
   * `conversation` is the wire value for a dispatch made in conversation (the `start_dispatch` tool
   * drafts directly and never asks the options route).
   */
  entry: HomeDispatchOptionsRequest["entry"];
  kind?: TaskKind;
  words?: string;
  context?: string;
  intent?: DispatchIntent;
  /** A path or a workspace repository name; the daemon resolves it (7.20). */
  repo?: string;
  /**
   * The flow is the launcher (7.4). A dismissed Start dialog and Just chat both mean
   * "carry on with my own work", so they end without the "Cancelled" line a person who chose to
   * dispatch and then backed out is given.
   */
  launcher?: boolean;
}

/** The line for a call that did not reach a daemon that answers, or the daemon's own refusal. */
export function unreachableLine(outcome: Failed): string {
  if (outcome.kind === "refused") return outcome.error;
  if (outcome.kind === "ended") return CANCELLED_NOTICE;
  if (outcome.kind === "down") return DAEMON_DOWN_NOTICE;
  if (outcome.kind === "off") return FLOW_OFF_NOTICE;
  return TOKEN_REFUSED_NOTICE;
}

/** Shows a closing line to the person, as a notice and a toast (7.11). */
function tell(host: FlowHost, session: FlowSession, line: string): void {
  // The daemon's answer is the truth whether or not the session is still there (the result carries
  // it), but its notice and toast would land in whichever session is current now.
  if (gone(session)) return;
  host.notice(line);
  host.toast(line);
}

/**
 * The daemon's own answer for a draft it does not have (expired, replaced, spent). Any other 404
 * (a missing route, a proxy) says nothing about the draft, so it is an error, not an expiry.
 */
export function isNoSuchDraft(outcome: Outcome<unknown>): boolean {
  return !outcome.ok && outcome.kind === "refused" && outcome.status === 404 && outcome.error === "no such draft";
}

/** Shows what went wrong as written and ends the flow. */
export function fail(host: FlowHost, outcome: Failed, session?: FlowSession): FlowResult {
  // The session ended under an open dialog: nothing was filed, and there is no one to tell.
  if (outcome.kind === "ended") return { outcome: "cancelled", line: CANCELLED_LINE };
  const line = isNoSuchDraft(outcome)
    ? EXPIRED_NOTICE
    : unreachableLine(outcome);
  // The line is the truth for the caller (the tool returns it) whether or not the session is still
  // there; only the notice is for the person, and it must not land in whichever session is current now.
  if (!session || !gone(session)) host.notice(line);
  return { outcome: "refused", line };
}

const baseName = (path: string): string => path.split("/").filter(Boolean).at(-1) ?? path;

/** The repository answers 400 with `unknown repository {name}` or `{name} matches {a}, {b}` (7.20). */
export function isRepoSelectorRefusal(outcome: Refused): boolean {
  return outcome.status === 400
    && (outcome.error.startsWith("unknown repository ")
      || outcome.error.startsWith("not a repository: ")
      // The daemon's ambiguity sentence is `{name} matches {path}, {path}`: a name (no slash), then at least
      // two absolute paths (it is only said when more than one repository matches).
      || /^[^/\n]+ matches \/.+, \//.test(outcome.error));
}

/** How many times a repository the daemon cannot resolve is tried in all, wherever it is asked. */
const REPO_ATTEMPTS = 3;

/**
 * The one policy for a repository the daemon refuses to resolve (7.20), shared by creating a draft
 * with a repository named up front and completing a draft that still needs one: `attempt` is tried
 * with the repository (none at first, unless `askFirst`), and each repository refusal is asked about
 * again in the person's words under Other, for `REPO_ATTEMPTS` attempts in all. The last refusal is
 * returned to be shown as written (asking again would only discard the answer), as is any refusal that
 * is not about the repository. `cancelled` means the person gave up at the question.
 */
async function retryRepository<T>(
  host: FlowHost,
  session: FlowSession,
  attempt: (repo: string | undefined) => Promise<Outcome<T>>,
  options: { askFirst: boolean; back?: boolean; keep?: string },
): Promise<Outcome<T> | { ok: false; kind: "cancelled" } | { ok: false; kind: "back" }> {
  let repo: string | undefined;
  const ask = async (question: string, keep: string | undefined) => {
    const typed = await askTextWith(host, "Repo", question, session, { ...(options.back ? { back: true } : {}), ...(keep === undefined ? {} : { keep }) });
    return typed;
  };
  if (options.askFirst) {
    const typed = await ask(NEEDS_REPO_QUESTION, options.keep);
    if (typed === BACK) return { ok: false, kind: "back" };
    if (typed === undefined) return { ok: false, kind: "cancelled" };
    repo = typed;
  }
  for (let tries = 1; ; tries += 1) {
    const result = await attempt(repo);
    if (result.ok || result.kind !== "refused" || !isRepoSelectorRefusal(result)) return result;
    if (tries >= REPO_ATTEMPTS) return result;
    // The repository the attempt just used is `repo`, or the one given up front (`options.keep`).
    const typed = await ask(`${result.error}. ${NEEDS_REPO_QUESTION}`, repo ?? options.keep);
    if (typed === BACK) return { ok: false, kind: "back" };
    if (typed === undefined) return { ok: false, kind: "cancelled" };
    repo = typed;
  }
}

/** Creates the draft, asking again about a repository the daemon cannot resolve (see `retryRepository`). */
export async function createDraftAsking(
  host: FlowHost,
  session: FlowSession,
  fields: Parameters<typeof createDraft>[2],
): Promise<Outcome<HomeDispatchDraftSummary> | { ok: false; kind: "cancelled" }>;
/** With `back`, the repository question carries the mod's Back and the answer may be `back`. */
export async function createDraftAsking(
  host: FlowHost,
  session: FlowSession,
  fields: Parameters<typeof createDraft>[2],
  options: { back: boolean; onRepo?: (accepted: string | undefined) => void },
): Promise<Outcome<HomeDispatchDraftSummary> | { ok: false; kind: "cancelled" } | { ok: false; kind: "back" }>;
export async function createDraftAsking(
  host: FlowHost,
  session: FlowSession,
  fields: Parameters<typeof createDraft>[2],
  options: { back?: boolean; onRepo?: (accepted: string | undefined) => void } = {},
): Promise<Outcome<HomeDispatchDraftSummary> | { ok: false; kind: "cancelled" } | { ok: false; kind: "back" }> {
  const attempt = async (repo: string | undefined) => {
    const created = await createDraft(host, session, repo === undefined ? fields : { ...fields, repo });
    if (created.ok) options.onRepo?.(repo ?? fields.repo);
    return created;
  };
  return retryRepository(host, session, attempt, { askFirst: false, ...(options.back ? { back: true } : {}), ...(fields.repo === undefined ? {} : { keep: fields.repo }) });
}

/** Fills the prompt box for the description (S12): the flow then waits, or `null` when it cannot be filled and a dialog must ask. */
async function fillDescriptionPrompt(host: FlowHost, session: FlowSession, summary: HomeDispatchDraftSummary, quiet: boolean): Promise<FlowResult | null> {
  // Never touch the prompt of a session other than the one that asked.
  if (session.live && !session.live()) return ended();
  let filled = true;
  try {
    filled = (await host.fillPrompt("/mission-dispatch ", session.live)) !== false;
  } catch {
    filled = false;
  }
  // The fill may have outlasted the session: an ended session must not leave its draft waiting in
  // state the next session reads. (The draft itself expires at the daemon.)
  if (session.live && !session.live()) return ended();
  if (filled) {
    // "Waiting" is only true if the next command can find the draft: the write is read back, because
    // the host swallows a refused write and drops a stale session's. Anything else means a typed
    // description would start a new brief, so the description is asked in a dialog instead.
    let saved = false;
    try {
      await host.paneState.set("draftId", summary.draftId);
      // The write may have outlasted the session: say nothing.
      if (session.live && !session.live()) return ended();
      saved = (await host.paneState.get("draftId")) === summary.draftId;
    } catch {
      saved = false;
    }
    // The read-back may have outlasted the session: it is waiting for nobody.
    if (gone(session)) return ended();
    if (saved) {
      // The Confirm dialog comes from a later command: remember the launcher so Esc there stays silent.
      if (quiet) session.launcherDrafts?.add(summary.draftId);
      host.notice(DESCRIBE_NOTICE);
      return { outcome: "waiting", line: DESCRIBE_NOTICE };
    }
    if (session.live && !session.live()) return ended();
    // The marker did not save, so the "/mission-dispatch " left in the composer would start a new
    // brief on submit, beside the dialog about to ask. Clear it; a refusal leaves nothing more to do.
    try {
      await host.fillPrompt("", session.live);
    } catch {
      // The dialog below still asks.
    }
    if (gone(session)) return ended();
  }
  return null;
}

/** The description for a draft that needs one: the prompt box when it can be filled, else a dialog (tool path, no Back). */
async function requestDescription(host: FlowHost, session: FlowSession, summary: HomeDispatchDraftSummary, quiet: boolean): Promise<FlowResult> {
  const filled = await fillDescriptionPrompt(host, session, summary, quiet);
  if (filled !== null) return filled;
  const words = await askText(host, "Task", DESCRIPTION_QUESTION, session);
  if (words === undefined) return cancel(host, session, summary.draftId, quiet);
  const updated = await updateDraft(host, session, summary.draftId, { words });
  return updated.ok ? confirmLoop(host, session, updated.value, undefined, quiet) : fail(host, updated);
}

/** Discards the draft at the daemon. `quiet` (the launcher) says nothing: the person only chose not to go on. */
async function cancel(host: FlowHost, session: FlowSession, draftId: string, quiet = false): Promise<FlowResult> {
  // A cancel the daemon never hears leaves a draft that expires on its own (7.6).
  await confirmDraft(host, session, draftId, "cancel");
  // The draft is cancelled either way; only a session that is still there is told.
  if (session.live && !session.live()) return ended();
  if (quiet) return ended();
  host.notice(CANCELLED_NOTICE);
  return { outcome: "cancelled", line: CANCELLED_LINE };
}

/** Whether the Claude session that started the flow has ended. */
function gone(session: FlowSession): boolean {
  return session.live !== undefined && !session.live();
}

/** The session ended under the flow: there is no one left to tell, so it ends quietly (cf. fail() for `ended`). */
function ended(): FlowResult {
  return { outcome: "cancelled", line: CANCELLED_LINE };
}

/** A dismissed dialog counts as Cancel (7.11); before a draft exists there is nothing to cancel at the daemon. */
function stop(host: FlowHost, session: FlowSession, quiet = false): FlowResult {
  // A session that has ended is not told it was cancelled, and neither is a launcher person who walked on.
  if (quiet || gone(session)) return ended();
  host.notice(CANCELLED_NOTICE);
  return { outcome: "cancelled", line: CANCELLED_LINE };
}

/**
 * A description given while a draft waits for it (7.11): the text, word for word. `null` means
 * the draft is gone (expired, replaced, confirmed), and the caller treats the text as a new brief.
 */
export async function describeDraft(host: FlowHost, session: FlowSession, draftId: string, words: string): Promise<FlowResult | null> {
  const updated = await updateDraft(host, session, draftId, { words });
  // The waiting marker goes only when the draft is spent or gone. A daemon that was briefly down,
  // or any other refusal, leaves the draft (and its kind, after work and repo) waiting, so typing
  // the description again reaches it instead of starting over.
  const spent = updated.ok || isNoSuchDraft(updated);
  const quiet = session.launcherDrafts?.has(draftId) === true;
  if (spent) {
    session.reminded?.delete(draftId);
    session.launcherDrafts?.delete(draftId);
    // Only this session's own marker is cleared: a replacement session may have its own by now.
    if (!session.live || session.live()) await host.paneState.set("draftId", null);
  }
  if (updated.ok) return confirmLoop(host, session, updated.value, undefined, quiet);
  if (isNoSuchDraft(updated)) return null;
  return fail(host, updated);
}

const CONFIRM_START = { label: "Start now", description: "Create the task and start it" };
const CONFIRM_BACKLOG = { label: "Save to backlog", description: "Create the task and leave it shelved" };
const CONFIRM_CHANGE = { label: "Change something", description: "Go back to the kind and after work" };
const CONFIRM_BACK = { label: BACK_LABEL, description: "Return to the previous question" };
const CONFIRM_CANCEL = { label: "Cancel", description: "Create nothing" };

/**
 * Shows the draft's summary and the confirm dialog, the intent's choice first (7.20), for a draft that
 * already exists. It is the step machine entered at Confirm: Change something is "go back to Kind"
 * on that machine, and a dismissed dialog is Cancel. There is no earlier dialog here, so no Back.
 */
export async function confirmLoop(
  host: FlowHost,
  session: FlowSession,
  first: HomeDispatchDraftSummary,
  intent: DispatchIntent | undefined,
  quiet = false,
): Promise<FlowResult> {
  return runSteps(host, session, { entry: "command", ...(intent === undefined ? {} : { intent }), ...(quiet ? { launcher: true } : {}) }, quiet, { resume: first });
}

/**
 * The task id of the daemon's one filed-but-not-started answer to a confirm: `409` with
 * `{ error, taskId, started: false }` (the task exists, shelved). Anything else carrying a task id
 * is not that answer. A 200 this build cannot read may describe a task that did start, so calling it
 * a backlog receipt would tell the person the opposite of what happened; it stays unreadable.
 */
export function filedButNotStarted(outcome: Outcome<unknown>): string | null {
  if (outcome.ok || outcome.kind !== "refused" || outcome.status !== 409) return null;
  const { taskId, started } = outcome.body;
  return typeof taskId === "string" && taskId !== "" && started === false ? taskId : null;
}

/** Files the draft and tells the person the outcome (7.11). */
async function file(host: FlowHost, session: FlowSession, summary: HomeDispatchDraftSummary, choice: "start" | "backlog"): Promise<FlowResult> {
  const result = await confirmDraft(host, session, summary.draftId, choice);
  const where = `${summary.kindLabel}, after work ${summary.afterWork}, in ${baseName(summary.repoRoot)}`;
  if (result.ok) {
    const taskId = result.value.taskId ?? "the task";
    const line = result.value.started ? `Started ${taskId}: ${where}.` : `Saved ${taskId} to the backlog: ${where}.`;
    tell(host, session, line);
    return { outcome: result.value.started ? "started" : "backlog", line, ...(result.value.taskId ? { taskId: result.value.taskId } : {}) };
  }
  // A start the daemon refused after filing the task: the task exists, shelved.
  const filed = filedButNotStarted(result);
  if (filed !== null && result.kind === "refused") {
    const line = `Saved ${filed} to the backlog; it did not start: ${result.error}`;
    tell(host, session, line);
    return { outcome: "backlog", line, taskId: filed };
  }
  // A refusal to a confirm can arrive after the session ended (the reply is kept): the result carries it.
  return fail(host, result, session);
}

/**
 * Takes a fresh draft to its confirm: a repository the draft still needs is asked for first, and
 * a description it still needs is requested in the prompt box.
 */
export async function completeDraft(
  host: FlowHost,
  session: FlowSession,
  first: HomeDispatchDraftSummary,
  intent: DispatchIntent | undefined,
  quiet = false,
): Promise<FlowResult> {
  let summary = first;
  if (summary.needs.includes("repo")) {
    // The same policy as creating a draft with a repository named up front.
    const draftId = summary.draftId;
    const updated = await retryRepository(host, session, (repo) => updateDraft(host, session, draftId, { repo: repo ?? "" }), { askFirst: true });
    if (!updated.ok) return updated.kind === "cancelled" || updated.kind === "back" ? cancel(host, session, draftId, quiet) : fail(host, updated);
    summary = updated.value;
  }
  return summary.needs.includes("description")
    ? requestDescription(host, session, summary, quiet)
    : confirmLoop(host, session, summary, intent, quiet);
}

/** The dialogs in the order they are asked. A step that does not apply is passed over, never asked. */
const STEPS = ["start", "kind", "after", "repo", "repoText", "describe", "confirm"] as const;
type Step = (typeof STEPS)[number];
type Questions = HomeDispatchOptionsResponse["questions"];

/**
 * The whole dispatch flow (7.11): Start (the launcher and a bare `/mission-dispatch`), Kind, After
 * work, Repo, the draft, the description, the confirm. The pages come from the daemon; the description and repository
 * prompts and the Confirm dialog are the mod's own (see the file header).
 */
export async function runDispatchFlow(host: FlowHost, session: FlowSession, input: DispatchInput): Promise<FlowResult> {
  // The launcher is silent on every dismissal before a task exists: Esc is the same as Just chat.
  return runSteps(host, session, input, input.launcher === true);
}

/**
 * The dispatch step machine (7.11): the steps, the answers given so far and the dialogs already shown
 * (the trail). Every dialog after the first carries the mod's Back, which returns to the previous
 * dialog with every answer kept (a text answer is offered back as `Keep what I typed`). Esc is only
 * ever "leave the flow", so the two never overlap. Back never creates, starts or files anything: going
 * back past a draft discards that draft at the daemon, and the next forward step makes a fresh one from
 * the answers. `resume` enters at Confirm for a draft that already exists (a description typed into
 * the prompt box, the quick-path tool), where Change something is the same go-back-to-Kind move.
 */
async function runSteps(
  host: FlowHost,
  session: FlowSession,
  input: DispatchInput,
  quiet: boolean,
  options: { resume?: HomeDispatchDraftSummary } = {},
): Promise<FlowResult> {
  let first: Questions | undefined;
  if (!options.resume) {
    const fetched = await fetchOptions(host, session, {
      entry: input.entry,
      ...(input.kind ? { kind: input.kind } : {}),
      ...(input.words ? { brief: input.words } : {}),
    });
    if (!fetched.ok) return fail(host, fetched);
    first = fetched.value.questions;
  }

  let draft = options.resume;
  const answers: { kind: TaskKind | undefined; workflowId: string | undefined; repo: string | undefined; words: string | undefined } = {
    kind: draft?.kind ?? input.kind,
    workflowId: undefined,
    repo: draft && draft.repoRoot !== "" ? draft.repoRoot : input.repo,
    words: draft?.words ?? input.words,
  };
  const context = input.context ?? draft?.context ?? undefined;
  const trail: Step[] = [];
  const cache = new Map<string, Questions>();
  let stale = false;
  let changing = false;
  let needsRepoText = false;
  let needsDescDialog = false;
  let repoUpdated = false;
  let kindShown = false;
  let step: Step = draft ? "confirm" : first && pagesOf(first, "start").length > 0 ? "start" : "kind";

  const next = (from: Step): Step => (changing && from === "after" ? "confirm" : STEPS[STEPS.indexOf(from) + 1]!);
  const canBack = (): boolean => trail.length > 0;
  const dropDraft = async (): Promise<void> => {
    if (!draft) return;
    const id = draft.draftId;
    draft = undefined;
    // A cancel the daemon never hears leaves a draft that expires on its own (7.6).
    await confirmDraft(host, session, id, "cancel");
  };
  /** Esc, Cancel and every dismissal: the flow ends, and a draft that exists is discarded. */
  const end = async (): Promise<FlowResult> => {
    if (!draft) return stop(host, session, quiet);
    const id = draft.draftId;
    draft = undefined;
    return cancel(host, session, id, quiet);
  };
  const goBack = async (from: Step): Promise<void> => {
    // Only the dialogs that sit on a draft discard it; Kind and After work leave it for Confirm to reuse.
    if (from === "confirm" || from === "describe" || from === "repoText") await dropDraft();
    step = trail.pop() ?? step;
  };
  const questionsFor = async (kind: TaskKind): Promise<Outcome<Questions>> => {
    if (first && kind === input.kind && input.entry !== "first-message") return { ok: true, value: first };
    const hit = cache.get(kind);
    if (hit) return { ok: true, value: hit };
    const fetched = await fetchOptions(host, session, { entry: "command", kind });
    if (!fetched.ok) return fetched;
    cache.set(kind, fetched.value.questions);
    return { ok: true, value: fetched.value.questions };
  };

  for (;;) {
    // Nothing is shown to a session that has ended.
    if (gone(session)) return ended();

    if (step === "start") {
      const pages = first ? pagesOf(first, "start") : [];
      if (pages.length === 0) { step = next(step); continue; }
      const pick = await askPages(host, pages, session);
      if (pick.kind !== "pick") return stop(host, session, quiet);
      // Just chat: the person goes on with their own work.
      if (pick.value === "chat") return stop(host, session, quiet);
      trail.push("start");
      step = next(step);
      continue;
    }

    if (step === "kind") {
      // A given kind skips this question on the way forward only; Back (or Change something) to it shows it.
      if (input.kind !== undefined && !changing && !kindShown) { step = next(step); continue; }
      kindShown = true;
      let pages = first ? pagesOf(first, "kind") : [];
      if (pages.length === 0) {
        // Change something at a draft whose kind was given: the kinds are asked as the daemon builds them.
        let kinds = cache.get("kinds");
        if (!kinds) {
          const fetched = await fetchOptions(host, session, { entry: "command", ...(answers.words ? { brief: answers.words } : {}) });
          if (!fetched.ok) return fail(host, fetched);
          kinds = fetched.value.questions;
          cache.set("kinds", kinds);
        }
        pages = pagesOf(kinds, "kind");
      }
      const pick = await askPages(host, pages, session, canBack());
      if (pick.kind === "back") { await goBack(step); continue; }
      if (pick.kind !== "pick") return end();
      // Check in on my tasks sits at the end of the launcher's kind list: it opens the pane and files nothing.
      if (pick.value === "check-in") {
        if (gone(session)) return ended();
        // Change something leaves a draft behind: checking in walks away from it, so it is discarded first.
        await dropDraft();
        if (gone(session)) return ended();
        const placed = await host.paneOpen({ tab: "needs-you", focus: true, ...(session.live ? { guard: session.live } : {}) });
        // A session that ended mid-open is also reported as not placed; it is told nothing.
        if (gone(session)) return ended();
        // The same line the pane commands give: a narrow window must not look like the pick was ignored.
        if (!placed.isPlaced) host.notice(PANE_WIDER_NOTICE);
        return { outcome: "pane", line: "" };
      }
      // After work belongs to the kind: a different kind forgets it, the same kind keeps its pick.
      if (pick.value !== answers.kind) answers.workflowId = undefined;
      answers.kind = pick.value as TaskKind;
      stale = true;
      trail.push("kind");
      step = next(step);
      continue;
    }

    if (step === "after") {
      if (answers.kind === undefined) return end();
      const questions = await questionsFor(answers.kind);
      if (!questions.ok) return fail(host, questions);
      const pages = pagesOf(questions.value, "after-work");
      if (pages.length === 0) { answers.workflowId = undefined; step = next(step); continue; }
      const pick = await askPages(host, pages, session, canBack());
      if (pick.kind === "back") { await goBack(step); continue; }
      if (pick.kind !== "pick") return end();
      answers.workflowId = pick.value;
      stale = true;
      trail.push("after");
      step = next(step);
      continue;
    }

    if (step === "repo") {
      const questions = answers.kind === undefined ? undefined : await questionsFor(answers.kind);
      if (questions && !questions.ok) return fail(host, questions);
      const pages = input.repo !== undefined || !questions?.ok ? [] : pagesOf(questions.value, "repo");
      if (pages.length === 0) { step = next(step); continue; }
      const pick = await askPages(host, pages, session, canBack());
      if (pick.kind === "back") { await goBack(step); continue; }
      if (pick.kind === "dismissed") return end();
      if (pick.kind === "other") {
        answers.repo = pick.text;
      } else if (pick.value !== "other") {
        answers.repo = pick.value;
      } else {
        // No second dialog for a session that ended under the first.
        if (gone(session)) return ended();
        const typed = await askTextWith(host, "Repo", NEEDS_REPO_QUESTION, session, { back: true, ...(answers.repo === undefined ? {} : { keep: answers.repo }) });
        // Back from the typed answer is back to the repository list.
        if (typed === BACK) continue;
        if (typed === undefined) return end();
        answers.repo = typed;
      }
      stale = true;
      trail.push("repo");
      step = next(step);
      continue;
    }

    if (step === "repoText") {
      // Asked only once the daemon said the draft needs a repository it could not infer.
      if (!needsRepoText) { step = next(step); continue; }
      if (draft) {
        // The draft exists: the repository completes it, with the one retry policy (7.20).
        const waiting = draft;
        let typedRepo = answers.repo;
        const updated = await retryRepository(
          host,
          session,
          (repo) => { typedRepo = repo; return updateDraft(host, session, waiting.draftId, { repo: repo ?? "" }); },
          { askFirst: true, back: canBack(), ...(answers.repo === undefined ? {} : { keep: answers.repo }) },
        );
        if (!updated.ok) {
          if (updated.kind === "back") { await goBack(step); continue; }
          return updated.kind === "cancelled" ? end() : fail(host, updated);
        }
        draft = updated.value;
        answers.repo = typedRepo;
        repoUpdated = true;
      } else {
        const typed = await askTextWith(host, "Repo", NEEDS_REPO_QUESTION, session, { back: canBack(), ...(answers.repo === undefined ? {} : { keep: answers.repo }) });
        if (typed === BACK) { await goBack(step); continue; }
        if (typed === undefined) return end();
        answers.repo = typed;
        stale = true;
      }
      trail.push("repoText");
      step = next(step);
      continue;
    }

    if (step === "describe") {
      // Asked only when the prompt box could not be filled for a description.
      if (!needsDescDialog) { step = next(step); continue; }
      const typed = await askTextWith(host, "Task", DESCRIPTION_QUESTION, session, { back: canBack(), ...(answers.words === undefined ? {} : { keep: answers.words }) });
      if (typed === BACK) { await goBack(step); continue; }
      if (typed === undefined) return end();
      answers.words = typed;
      if (draft) {
        const updated = await updateDraft(host, session, draft.draftId, { words: typed });
        if (!updated.ok) return fail(host, updated);
        draft = updated.value;
      }
      trail.push("describe");
      step = next(step);
      continue;
    }

    // Confirm: the draft is made from the answers, unless one still matches them.
    changing = false;
    if (draft && stale) await dropDraft();
    if (!draft) {
      if (answers.kind === undefined) return end();
      const created = await createDraftAsking(
        host,
        session,
        {
          kind: answers.kind,
          ...(answers.workflowId === undefined ? {} : { workflowId: answers.workflowId }),
          ...(answers.repo === undefined ? {} : { repo: answers.repo }),
          ...(answers.words === undefined ? {} : { words: answers.words }),
          ...(context === undefined ? {} : { context }),
          ...(input.intent === undefined ? {} : { intent: input.intent }),
        },
        {
          back: canBack(),
          // The repository the daemon accepted may be one typed after a refusal: that is the answer kept.
          onRepo: (accepted) => { if (accepted !== undefined) answers.repo = accepted; },
        },
      );
      if (!created.ok) {
        if (created.kind === "back") { await goBack(step); continue; }
        return created.kind === "cancelled" ? end() : fail(host, created);
      }
      draft = created.value;
      stale = false;
    }
    // What the draft still needs, in the order the person is asked: a repository, then the words.
    if (draft.needs.includes("repo") && !repoUpdated) {
      needsRepoText = true;
      step = "repoText";
      continue;
    }
    if (draft.needs.includes("description") && !needsDescDialog) {
      const filled = await fillDescriptionPrompt(host, session, draft, quiet);
      if (filled !== null) return filled;
      needsDescDialog = true;
      step = "describe";
      continue;
    }

    const summary = draft;
    host.notice(summary.text);
    const choices = input.intent === "backlog" ? [CONFIRM_BACKLOG, CONFIRM_START] : [CONFIRM_START, CONFIRM_BACKLOG];
    // The dialog tool takes four options. Back takes the fourth, so Cancel is Esc there (it only ever means
    // leave the flow); with no Back to show, Cancel is the fourth option as before.
    const options = canBack() ? [...choices, CONFIRM_CHANGE, CONFIRM_BACK] : [...choices, CONFIRM_CHANGE, CONFIRM_CANCEL];
    const answer = await host.ask({ header: "Confirm", question: "Start this task?", options });
    if (answer.kind !== "pick" || answer.label === CONFIRM_CANCEL.label) return end();
    if (answer.label === CONFIRM_START.label) return file(host, session, summary, "start");
    if (answer.label === CONFIRM_BACKLOG.label) return file(host, session, summary, "backlog");
    // The answer may have arrived after the session ended: no notice or dialog follows it.
    if (gone(session)) return ended();
    if (answer.label === CONFIRM_BACK.label && canBack()) { await goBack("confirm"); continue; }
    // Change something: back to Kind, then After work, then this dialog again; Back from Kind returns here.
    host.notice(`Current kind: ${summary.kindLabel}.`);
    changing = true;
    trail.push("confirm");
    step = "kind";
  }
}


/**
 * A blank `/mission-dispatch` while a draft waits for its description. The first time it asks
 * again for the description (and fills the prompt box again); the second drops the draft, so a
 * person who changed their mind is not stuck. Returns null when the flow should start over.
 */
export async function remindOrDropWaitingDraft(host: FlowHost, session: FlowSession, draftId: string): Promise<FlowResult | null> {
  // The waiting-draft read that led here may have outlasted the session.
  if (session.live && !session.live()) return { outcome: "cancelled", line: CANCELLED_LINE };
  const reminded = session.reminded ?? new Set<string>();
  if (!reminded.has(draftId)) {
    reminded.add(draftId);
    try {
      await host.fillPrompt("/mission-dispatch ", session.live);
    } catch {
      // The notice below says what to type.
    }
    if (session.live && !session.live()) return { outcome: "cancelled", line: CANCELLED_LINE };
    host.notice(`${DESCRIBE_NOTICE} ${DROP_HINT}`);
    return { outcome: "waiting", line: DESCRIBE_NOTICE };
  }
  const dropped = await confirmDraft(host, session, draftId, "cancel");
  if (session.live && !session.live()) return { outcome: "cancelled", line: CANCELLED_LINE };
  // Only a cancel the daemon took, or its word that the draft is already gone, retires the marker.
  // Anything else (a daemon that is down, a refusal) leaves the draft waiting and still reminded, so
  // the next blank command tries the drop again instead of losing a draft that still exists.
  if (!dropped.ok && !isNoSuchDraft(dropped)) {
    const line = `${DROP_FAILED_NOTICE} ${unreachableLine(dropped)}`;
    host.notice(line);
    return { outcome: "refused", line };
  }
  reminded.delete(draftId);
  await host.paneState.set("draftId", null);
  // Clearing the marker may have outlasted the session: nothing is said and nothing starts over.
  if (gone(session)) return ended();
  host.notice(DROPPED_NOTICE);
  return null;
}
