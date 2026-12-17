import type { HomeDispatchInboxItem } from "@shared/home-dispatch.ts";
import type { HomeDispatchRetroResult } from "@shared/home-dispatch-retro.ts";
import { span } from "../../mod/pane/roles.ts";
import { clip, plain } from "../../mod/pane/text.ts";
import type { PaneNode } from "../../mod/pane/types.ts";
import { cardColumns } from "./inbox-card.ts";
import type { InboxSections } from "./inbox-model.ts";

/**
 * Running a retro from the pane. The daemon decides when one is worth offering (`item.retro`) and
 * starts it (`POST /dispatch/tasks/{taskId}/retro`); this module only words what it said, draws the
 * button and the picker `/mission-retro` opens, and keeps the pure rules a test reads without the
 * engine. Nothing here reads the daemon's rule again: an item with no `retro` block has no offer.
 */

/** What the pane remembers about a task's retro, so its row can say what happened. */
export interface RetroNote {
  tone: "ok" | "error";
  text: string;
  /**
   * The retro text is in the worker's prompt box but was not sent. Running it again would type it a
   * second time, so this stays until the person acts (a status notice that still needs them is never
   * hidden by a click), and the button does not come back.
   */
  sticky: boolean;
}

/** The task a retro is for, by id, with its title for the result line. */
export interface RetroTarget {
  taskId: string;
  title: string;
}

export interface RetroActions {
  /** Starts the task's retro. A second press while one is on its way sends nothing. */
  runRetro: (target: RetroTarget) => void | Promise<void>;
  /** Closes a settled result line, or a sticky one the person says they have dealt with. */
  dismissRetro: (taskId: string) => void;
  /** Leaves the picker without starting anything. */
  closeRetroPicker: () => void;
}

/** What the pane holds for retros, in the snapshot. */
export interface RetroProgress {
  /** Tasks whose retro has started (or typed into a prompt box): no button, even after a reopen. */
  started: ReadonlySet<string>;
  /** The task whose retro is on its way, if any. One at a time. */
  running: string | null;
  notes: ReadonlyMap<string, RetroNote>;
  /** Whether `/mission-retro` is asking which task. */
  picking: boolean;
}

export const NO_RETRO: RetroProgress = { started: new Set(), running: null, notes: new Map(), picking: false };

/** The offer on an item, in plain words, or null when the daemon made none or a retro has started. */
export function retroOffer(item: Pick<HomeDispatchInboxItem, "taskId" | "retro">, started: ReadonlySet<string>): { because: string } | null {
  if (!item.retro || started.has(item.taskId)) return null;
  const words = item.retro.because.map((reason) => plain(reason)).filter((reason) => reason !== "");
  return { because: words.length > 0 ? words.join(" and ") : "its work is done" };
}

/** What a started retro did, in plain words for the task's row. */
export function retroResultLine(title: string, result: HomeDispatchRetroResult): string {
  const name = plain(title);
  const task = result.task ? plain(result.task.title) : null;
  switch (result.outcome) {
    case "sent":
      return `Retro sent to ${name}.`;
    case "filed":
      return task ? `Retro filed as a task: ${task}.` : "Retro filed as a task.";
    case "started":
      return task ? `Retro follow-up started: ${task}.` : "Retro follow-up started.";
    case "queued":
      return task ? `Retro queued: ${task}.` : "Retro queued.";
    case undefined:
      return plain(result.message);
  }
}

/** Why a retro could not be asked for at all: the daemon is older than this mod. */
export const RETRO_DAEMON_OLDER = "This Mission Control is older than this mod and cannot run a retro. Update Mission Control, then try again.";

/**
 * A retro refusal in plain words. A coded refusal already carries its sentence; a delivery failure
 * says whether the text reached the prompt box.
 */
export function retroRefusalNote(result: HomeDispatchRetroResult): RetroNote {
  return { tone: "error", text: plain(result.message), sticky: result.pasted === true };
}

/** The tasks `/mission-retro` offers: those with an offer first, then the rest, newest change first. Backlog tasks have no worker to retro. */
export function retroPickerItems(sections: InboxSections, started: ReadonlySet<string>): HomeDispatchInboxItem[] {
  return sections.items
    .filter((item) => !item.resident && item.state !== "queued" && item.state !== "shelved")
    .sort(
      (a, b) =>
        Number(retroOffer(b, started) !== null) - Number(retroOffer(a, started) !== null) ||
        b.changedAt - a.changedAt ||
        a.title.localeCompare(b.title),
    );
}

const text = (spans: ReturnType<typeof span>[]): PaneNode => ({ kind: "text", line: { spans } });

/**
 * The offer under a card or a followed header: one line saying why, then the button. Nothing when the
 * task has no offer, and nothing greyed out in its place.
 */
export function retroOfferNodes(item: Pick<HomeDispatchInboxItem, "taskId" | "title" | "retro">, progress: RetroProgress, columns: number, actions: Pick<RetroActions, "runRetro">): PaneNode[] {
  const offer = retroOffer(item, progress.started);
  if (!offer) return [];
  const target: RetroTarget = { taskId: item.taskId, title: item.title };
  const sending = progress.running === item.taskId;
  return [
    text([span(clip(`A retro is worth running: ${offer.because}.`, cardColumns(columns)), "meta")]),
    {
      kind: "button",
      button: { key: `retro:${item.taskId}`, label: "Run retro", group: "action", ...(sending ? { dim: true } : {}), press: () => actions.runRetro(target) },
    },
  ];
}

/**
 * What happened to a task's retro, as one line under its row. A settled one is a single plain button
 * (a click closes it, as every status notice here does) whose Dismiss label is the keyboard's way to the
 * same close. A sticky one is words plus a button that says what pressing it means, so a stray click
 * never hides the one thing the person still has to do.
 */
export function retroNoteNodes(taskId: string, progress: RetroProgress, actions: Pick<RetroActions, "dismissRetro">): PaneNode[] {
  const note = progress.notes.get(taskId);
  if (!note) return [];
  const role = note.tone === "error" ? "blocked" : "ready";
  if (note.sticky) {
    return [
      text([span(note.text, role)]),
      { kind: "button", button: { key: `retro-note:${taskId}`, label: "I've submitted it", group: "action", press: () => actions.dismissRetro(taskId) } },
    ];
  }
  return [
    {
      kind: "button",
      button: { key: `retro-note:${taskId}`, label: "Dismiss", group: "nav", plain: true, spans: [span(note.text, role), span("  Dismiss", "meta")], press: () => actions.dismissRetro(taskId) },
    },
  ];
}

/** The picker `/mission-retro` opens when no worker is followed: tasks with an offer first. Back leaves it, sending nothing. */
export function retroPickerNodes(sections: InboxSections | null, progress: RetroProgress, columns: number, actions: RetroActions): PaneNode[] {
  const out: PaneNode[] = [
    { kind: "button", button: { key: "retro-picker:back", label: "← Back to inbox", group: "nav", plain: true, press: () => actions.closeRetroPicker() } },
    text([span("Run a retro for which task?", "strong")]),
  ];
  const items = sections ? retroPickerItems(sections, progress.started) : [];
  if (items.length === 0) out.push(text([span("No task has a worker to run a retro from.", "meta")]));
  // Every task is listed: the pane scrolls, and a cap could cut a ready-to-ship task that has no offer.
  for (const item of items) {
    // Its retro text sits in the worker's prompt box unsent: picking it again would type it twice.
    if (progress.notes.get(item.taskId)?.sticky) {
      out.push(text([span(clip(plain(item.title), Math.max(8, cardColumns(columns) - 40)), "meta"), span("  retro is in its prompt box, not submitted", "waiting")]));
      continue;
    }
    const offered = retroOffer(item, progress.started) !== null;
    out.push({
      kind: "button",
      button: {
        key: `retro-pick:${item.taskId}`,
        label: clip(plain(item.title), cardColumns(columns) - 4),
        group: "action",
        spans: [span(clip(plain(item.title), Math.max(8, cardColumns(columns) - 18)), "strong"), ...(offered ? [span("  retro worth running", "ready")] : [])],
        ...(progress.running === item.taskId ? { dim: true } : {}),
        press: () => actions.runRetro({ taskId: item.taskId, title: item.title }),
      },
    });
  }
  out.push(text([span("Esc or Back cancels. Nothing starts until you pick one.", "meta")]));
  return out;
}
