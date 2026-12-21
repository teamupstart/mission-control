import {
  type HomeDispatchLaunchCandidate,
  type HomeDispatchLaunchContext,
  type HomeDispatchTaskLaunchContext,
  type LaunchContextPart,
  LAUNCH_CONTEXT_CANDIDATE_LIMIT,
  LAUNCH_CONTEXT_PARTS,
  LAUNCH_SHAPING_PARTS,
} from "@shared/home-dispatch.ts";
import { announcedSkills, shapingCountsLabel, type TaskShaping, type TaskSkillPrompt } from "@shared/shaping.ts";
import type { Task } from "@shared/types.ts";
import { utf8Bytes } from "../util/utf8.ts";
import { repoNameOf } from "./inbox.ts";

// The named parts of a launch-context answer (`get_launch_context`, `mctl describe --part`).
//
// The card's sections (standing, skill, contract, context) come from `composeLaunchContext`. The
// shaping parts come from the task's stored shaping record, the one `GET /api/tasks/:id/shaping`
// returns to the dashboard's task context card, so they work without a live worker and match it
// field for field. Nothing here re-composes the delivered text or reads it back apart: it is one
// stored section, and a shaper's body is untrusted and may hold any heading.

/** The note shown beside the combined text when a request is about one shaper. */
export const COMBINED_TEXT_NOTE = "Mission Control stores the delivered context as one section, so this text includes every shaper's entries.";

/** What the shaping parts read: the record, the delivered section, and the launch's After work prompt. */
export interface ShapingRead {
  enabled: boolean;
  summary: TaskShaping | null;
  afterWork: TaskSkillPrompt | null;
}

/** Why there is no record to show, or null when there is one. */
function missingWhy(read: ShapingRead): string | null {
  if (!read.enabled) return "Task shaping is off, so no task context was recorded for this task.";
  if (!read.summary) return "No shaper applied to this task's launch, or its record describes another launch.";
  return null;
}

/** Whether `shaper` names this one: its id or label exactly, else part of its label, in any letter case. */
function namesShaper(wanted: string, shaper: { id: string; label: string }): boolean {
  const name = wanted.trim().toLowerCase();
  return shaper.id.toLowerCase() === name || shaper.label.toLowerCase() === name;
}

function shapersNamed<T extends { id: string; label: string }>(all: readonly T[], wanted: string | undefined): T[] {
  if (wanted === undefined || wanted.trim() === "") return [...all];
  const exact = all.filter((shaper) => namesShaper(wanted, shaper));
  if (exact.length > 0) return exact;
  const name = wanted.trim().toLowerCase();
  return all.filter((shaper) => shaper.label.toLowerCase().includes(name));
}

export interface PartsInput {
  /** The card, composed in full (and with `markNotKept` applied for a session-less read). */
  launch: HomeDispatchLaunchContext;
  shaping: ShapingRead;
  parts: readonly LaunchContextPart[];
  /** A shaper the request is about, or undefined. */
  shaper?: string;
}

type PartsAnswer = Pick<HomeDispatchTaskLaunchContext, "parts" | "launch" | "shapers" | "skills" | "afterWork" | "text">;

/**
 * The summary's words. A degraded section says why before it says how much, and the summary always names
 * its entries and skills. When a shaper still added something, the section's own detail already says who
 * added how many entries and which skills, after the reason; only a degraded launch that added nothing
 * has the count to add, so it is never said twice.
 */
function contextDetail(section: { state: string; detail: string }, summary: TaskShaping | null): string {
  if (section.state !== "degraded" || !summary) return section.detail;
  const added = summary.entries > 0 || announcedSkills(summary).length > 0;
  return added ? section.detail : `${section.detail} · ${shapingCountsLabel(summary)}`;
}

/**
 * The answer's parts. `launch.sections` keeps only the card sections that were asked for, and its
 * `context` section carries the summary without the text: the text is the `text` part, so asking
 * for the summary never pays for the delivered bytes.
 */
export function composeParts(input: PartsInput): PartsAnswer {
  const { launch, shaping, shaper } = input;
  const filtered = shaper !== undefined && shaper.trim() !== "";
  // A request about one shaper shows that shaper's record beside the text, even when only `text` was named.
  const parts = filtered && input.parts.includes("text") && !input.parts.includes("shapers")
    ? LAUNCH_CONTEXT_PARTS.filter((part) => part === "shapers" || input.parts.includes(part))
    : input.parts;
  const wanted = new Set(parts);
  const sections = launch.sections
    .filter((section) => wanted.has(section.id as LaunchContextPart))
    .map((section) => (section.id === "context" ? { ...section, text: null, detail: contextDetail(section, shaping.summary) } : section));
  const answer: PartsAnswer = {
    parts: [...parts],
    launch: { sessionId: launch.sessionId, bytes: sections.reduce((sum, section) => sum + (section.bytes ?? 0), 0), sections },
  };
  if (!LAUNCH_SHAPING_PARTS.some((part) => wanted.has(part))) return answer;

  const { summary } = shaping;
  const why = missingWhy(shaping);
  const available = why === null;
  const matched = summary ? shapersNamed(summary.shapers, shaper) : [];
  const several = filtered && matched.length > 1
    ? `"${shaper}" matches ${matched.length} shapers: ${matched.map((s) => `${s.label} (${s.id})`).join(", ")}. None is shown: name one by its id.`
    : null;
  // A name that fits several shapers selects none of them: the operator chooses one, so nothing is attributed to the wrong shaper.
  const shapers = several === null ? matched : [];
  const noShaper = filtered && summary && shapers.length === 0
    ? `No shaper matches "${shaper}". Ran: ${summary.shapers.map((s) => s.label).join(", ") || "none"}.`
    : null;

  if (wanted.has("shapers")) {
    answer.shapers = {
      available,
      reason: why ?? several ?? noShaper,
      record: summary
        ? {
            state: summary.state, at: summary.at, entries: summary.entries, bytes: summary.bytes,
            durationMs: summary.durationMs, truncated: summary.truncated, limit: summary.limit ?? null,
          }
        : null,
      shapers,
    };
  }
  if (wanted.has("skills")) {
    const routedBy = (id: string) => summary?.shapers.find((s) => s.id === id)?.label ?? id;
    const routed = (summary?.skills ?? []).filter((skill) => !filtered || shapers.some((s) => s.id === skill.shaper));
    answer.skills = {
      available,
      reason: why ?? several ?? (routed.length === 0 ? (noShaper ?? "No skill was routed for this launch.") : null),
      skills: routed.map((skill) => ({ ...skill, routedBy: routedBy(skill.shaper) })),
    };
  }
  if (wanted.has("after-work")) {
    const names = summary ? announcedSkills(summary).filter((skill) => skill.lifecyclePoint === "after-work").map((skill) => skill.name) : [];
    answer.afterWork = {
      available,
      reason: why ?? (names.length === 0 && !shaping.afterWork ? "No skill chose the After work for this launch." : null),
      skills: names,
      prompt: summary ? shaping.afterWork : null,
    };
  }
  if (wanted.has("text")) {
    const stored = launch.sections.find((section) => section.id === "context");
    const text = stored?.text ?? null;
    answer.text = {
      available: text !== null,
      reason: text !== null ? null : (why ?? stored?.note ?? stored?.detail ?? "The delivered text could not be loaded."),
      text,
      bytes: text === null ? null : utf8Bytes(text),
      // One stored section: a request about one shaper still gets all of it, and is told so.
      note: text !== null && filtered ? COMBINED_TEXT_NOTE : null,
    };
  }
  return answer;
}

/** When a task launched, or null for one with no dispatch time (it may still hold a session). */
const launchedAt = (task: Task): number | null => task.dispatchedAt ?? null;

/** Whether the task ever launched: it has a dispatch time or a worker session pointer. */
const hasLaunched = (task: Task): boolean => task.dispatchedAt !== null && task.dispatchedAt !== undefined || Boolean(task.sessionId);

function candidateFor(task: Task, finished: boolean): HomeDispatchLaunchCandidate {
  return {
    id: task.id, title: task.title, callSign: task.callSign ?? null, kind: task.kind, status: task.status,
    repoName: repoNameOf(task.repoRoot ?? null), launchedAt: launchedAt(task), finished,
  };
}

/**
 * Who the operator may mean. Running tasks only, newest launch first; when none is running, the
 * most recently finished tasks that did launch, marked finished. With `uncapped` (an ambiguous name)
 * every task in `pool` is listed, never launched ones included. `pool` narrows the search to the
 * tasks a name fit when it was ambiguous.
 */
export function launchCandidates(pool: readonly Task[], options: { uncapped?: boolean } = {}): { candidates: HomeDispatchLaunchCandidate[]; finished: boolean } {
  // A name that fit several tasks lists every match, so none is left without an id to retry with.
  const cap = (list: HomeDispatchLaunchCandidate[]) => (options.uncapped ? list : list.slice(0, LAUNCH_CONTEXT_CANDIDATE_LIMIT));
  const newest = (a: Task, b: Task) => (b.dispatchedAt ?? b.createdAt) - (a.dispatchedAt ?? a.createdAt);
  const running = pool.filter((task) => task.status === "running").sort(newest);
  const ended = pool
    .filter((task) => (task.status === "done" || task.status === "failed" || task.status === "cancelled") && hasLaunched(task))
    .sort((a, b) => (b.completedAt ?? b.updatedAt) - (a.completedAt ?? a.updatedAt));
  if (options.uncapped) {
    // An ambiguous name lists every match, running first, then finished, then those that never launched
    // (a backlog task has an id too), so the operator can name any of them.
    const endedIds = new Set(ended.map((task) => task.id));
    const others = pool.filter((task) => task.status !== "running" && !endedIds.has(task.id)).sort(newest);
    return {
      candidates: [...running.map((task) => candidateFor(task, false)), ...ended.map((task) => candidateFor(task, true)), ...others.map((task) => candidateFor(task, false))],
      finished: running.length === 0 && others.length === 0 && ended.length > 0,
    };
  }
  if (running.length > 0) return { candidates: cap(running.map((task) => candidateFor(task, false))), finished: false };
  return { candidates: cap(ended.map((task) => candidateFor(task, true))), finished: true };
}
