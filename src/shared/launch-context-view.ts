import {
  HomeDispatchLaunchContextCandidatesSchema,
  HomeDispatchTaskLaunchContextSchema,
  type HomeDispatchLaunchContextCandidates,
  type HomeDispatchLaunchContextSection,
  type HomeDispatchTaskLaunchContext,
  type LaunchContextPart,
} from "./home-dispatch.ts";
import { SHAPER_OUTCOME_WORDS, type ShapingShaperSummary, type TaskSkillPrompt } from "./shaping.ts";

// How a launch-context answer is worded for a person: one header line per part ("Shapers · 2 ran,
// 1 skipped") and the part's lines in full. `mctl describe`, the MCP tool on harnesses that show
// raw text (Codex, Pi) and Claude Code's redrawn row all read these, so the words never differ.
// Nothing here composes or splits delivered text: it is printed exactly as the daemon stored it.

/** `1.2 KB`, for a size. The daemon's byte count is exact in the JSON. */
export function sizeWords(bytes: number | null): string | null {
  if (bytes === null) return null;
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
}

const seconds = (ms: number): string => (ms < 1000 ? `${ms} ms` : `${Math.round(ms / 100) / 10} s`);
const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** One part of the answer, ready to draw: a title, a one-line summary and the lines under it. */
export interface LaunchPartView {
  part: LaunchContextPart;
  label: string;
  /** What the collapsed header says after the label. */
  summary: string;
  /** The part in full. Never empty for a part that has anything to show. */
  lines: string[];
}

const SECTION_PART_LABELS: Record<string, string> = { standing: "Standing", skill: "Task skill", contract: "Contract", context: "Context" };

function sectionView(section: HomeDispatchLaunchContextSection): LaunchPartView {
  const summary = [section.state === "sent" ? null : section.state, section.detail, sizeWords(section.bytes)].filter((p) => p).join(" · ");
  const lines: string[] = [];
  if (section.note) lines.push(section.note);
  if (section.text !== null) lines.push("", section.text);
  return { part: section.id as LaunchContextPart, label: SECTION_PART_LABELS[section.id] ?? section.label, summary, lines };
}

/** The group counts a shapers header uses: ran, degraded, skipped (unavailable) and failed. */
export function shaperCountsWords(shapers: readonly ShapingShaperSummary[]): string {
  const count = (outcomes: readonly string[]) => shapers.filter((s) => outcomes.includes(s.outcome)).length;
  const groups: [number, string][] = [
    [count(["ok"]), "ran"],
    [count(["degraded"]), "degraded"],
    [count(["unavailable"]), "skipped"],
    [count(["failed", "timed_out", "invalid"]), "failed"],
  ];
  const words = groups.filter(([n]) => n > 0).map(([n, label]) => `${n} ${label}`);
  return words.length === 0 ? "none ran" : words.join(", ");
}

function shaperLine(shaper: ShapingShaperSummary): string {
  const facts = [
    shaper.stage, SHAPER_OUTCOME_WORDS[shaper.outcome], plural(shaper.entries, "entry", "entries"), `${shaper.bytes} B`, seconds(shaper.durationMs),
    shaper.truncated ? "truncated" : null, shaper.redacted ? "a credential value was removed" : null,
  ].filter((p) => p);
  return `- ${shaper.label} (${shaper.outcome}): ${facts.join(" · ")}${shaper.reason ? `\n    ${shaper.reason}` : ""}`;
}

function promptWords(prompt: TaskSkillPrompt): string {
  const at = prompt.deliveredAt === null ? "" : ` at ${new Date(prompt.deliveredAt).toISOString()}`;
  const skills = prompt.skills.length > 0 ? ` for ${prompt.skills.join(", ")}` : "";
  return `${prompt.state}${at}${skills}${prompt.reason ? `: ${prompt.reason}` : ""}`;
}

type PartView = (read: HomeDispatchTaskLaunchContext) => LaunchPartView | null;

const unrecorded = (label: string, part: LaunchContextPart, reason: string | null, fallback: string): LaunchPartView =>
  ({ part, label, summary: "not recorded", lines: [reason ?? fallback] });

/** A card section's part: drawn from `launch.sections`, or null when the answer carries no such section. */
const sectionPart = (part: LaunchContextPart): PartView => (read) => {
  const section = read.launch.sections.find((s) => s.id === part);
  return section ? sectionView(section) : null;
};

/**
 * Every part's view, in one table keyed by part. It is exhaustive, so a part added to
 * `LAUNCH_CONTEXT_PARTS` does not compile until it has a row here, and `mctl describe`, the MCP tool's
 * plain text and the mod's row all read it. A row returns null only when its data is absent from the
 * answer; `launchPartViews` then draws a visible "missing" line, never nothing.
 */
const PART_VIEWS: Record<LaunchContextPart, PartView> = {
  standing: sectionPart("standing"),
  skill: sectionPart("skill"),
  contract: sectionPart("contract"),
  context: sectionPart("context"),
  shapers: (read) => {
    const part = read.shapers;
    if (!part) return null;
    if (!part.available) return unrecorded("Shapers", "shapers", part.reason, "No shaper record.");
    const { shapers, record } = part;
    if (shapers.length === 0) return { part: "shapers", label: "Shapers", summary: "none", lines: [part.reason ?? "No shaper ran."] };
    const head = record
      ? `${record.state === "degraded" ? "Degraded" : "OK"}: ${plural(record.entries, "entry", "entries")}, ${record.bytes} bytes, in ${seconds(record.durationMs)}.${record.truncated ? ` Truncated${record.limit ? ` (${record.limit.reason}, so the section had ${record.limit.bytes} bytes)` : ""}.` : ""}`
      : "";
    return { part: "shapers", label: "Shapers", summary: shaperCountsWords(shapers), lines: [...(head ? [head] : []), ...shapers.map(shaperLine)] };
  },
  skills: (read) => {
    const part = read.skills;
    if (!part) return null;
    if (!part.available) return unrecorded("Skills", "skills", part.reason, "No skill record.");
    const { skills } = part;
    if (skills.length === 0) return { part: "skills", label: "Skills", summary: "none", lines: [part.reason ?? "No skill was routed."] };
    const lines = skills.map((skill) => [
      `- ${skill.name} (${skill.state}): ${skill.lifecyclePoint} · routed by ${skill.routedBy} · ${skill.verified ? "verified" : "not verified"}`,
      skill.repositories.length > 0 ? ` · ${skill.repositories.join(", ")}` : "",
      `\n    reason ${skill.reasonId}${skill.reason ? `: ${skill.reason}` : ""}`,
    ].join(""));
    return { part: "skills", label: "Skills", summary: plural(skills.length, "routed skill", "routed skills"), lines };
  },
  "after-work": (read) => {
    const part = read.afterWork;
    if (!part) return null;
    if (!part.available) return unrecorded("After work", "after-work", part.reason, "No After work was recorded.");
    const { skills, prompt } = part;
    return {
      part: "after-work", label: "After work",
      summary: [skills.length > 0 ? plural(skills.length, "skill", "skills") : "no skills", prompt ? `prompt ${prompt.state}` : "no prompt"].join(" · "),
      lines: [
        skills.length > 0 ? `Skills that chose the After work: ${skills.join(", ")}` : "No skill chose the After work.",
        prompt ? `After work prompt: ${promptWords(prompt)}` : "After work prompt: not written for this launch.",
      ],
    };
  },
  text: (read) => {
    const part = read.text;
    if (!part) return null;
    if (part.text === null) return unrecorded("Delivered text", "text", part.reason, "The delivered text could not be loaded.");
    return { part: "text", label: "Delivered text", summary: sizeWords(part.bytes) ?? "", lines: [...(part.note ? [part.note] : []), "", part.text] };
  },
};

/** The answer's parts, in drawing order, each ready to draw. A listed part whose data is absent says so. */
export function launchPartViews(read: HomeDispatchTaskLaunchContext): LaunchPartView[] {
  return read.parts.map((part) => PART_VIEWS[part](read) ?? { part, label: part, summary: "missing", lines: [`The answer lists ${part} but carries no data for it.`] });
}

/** How a renderer styles; `mctl` colors, the MCP tool does not. */
export interface TextStyle {
  strong: (text: string) => string;
  quiet: (text: string) => string;
}
export const PLAIN_STYLE: TextStyle = { strong: (text) => text, quiet: (text) => text };

/** The answer as labelled plain text: the task line, then each part's header and lines in full. */
export function renderLaunchContextText(read: HomeDispatchTaskLaunchContext, style: TextStyle = PLAIN_STYLE): string[] {
  const { task } = read;
  const lines = [`${style.strong(task.title)}${task.callSign ? ` "${task.callSign}"` : ""}  ${style.quiet([task.kind, task.status, task.repoName].filter((p) => p).join(" · "))}`];
  if (read.notice) lines.push(read.notice);
  for (const view of launchPartViews(read)) lines.push("", `${style.strong(view.label)}  ${view.summary}`, ...view.lines);
  return lines;
}

const launchedWords = (at: number | null): string => (at === null ? "not launched" : `launched ${new Date(at).toISOString().replace("T", " ").slice(0, 16)} UTC`);

/** The candidates as a numbered list, for a person or a harness with no question dialog. */
export function renderCandidatesText(read: HomeDispatchLaunchContextCandidates, style: TextStyle = PLAIN_STYLE): string[] {
  const lines = [read.notice];
  read.candidates.forEach((c, i) => {
    const facts = [c.status, c.repoName, c.finished ? "finished" : null, launchedWords(c.launchedAt)].filter((p) => p).join(" · ");
    lines.push(`${i + 1}. ${style.strong(c.callSign ?? c.title)}${c.callSign ? ` ${c.title}` : ""}  ${style.quiet(facts)}  id ${c.id}`);
  });
  return lines;
}

/**
 * The tool's text for the model. Claude Code gets the daemon's JSON, whole: its mod redraws the row
 * from it as one collapsed line per part, and the model still reads every part in full. A harness
 * that shows the raw result (Codex, Pi) gets the same parts as labelled plain text. An answer that
 * does not parse as either shape is passed on as JSON, so nothing is dropped.
 */
export function launchContextAnswerText(answer: unknown, client: string | undefined): string {
  const json = JSON.stringify(answer, null, 2);
  if (client !== undefined && /claude/i.test(client)) return json;
  const read = HomeDispatchTaskLaunchContextSchema.safeParse(answer);
  if (read.success) return renderLaunchContextText(read.data).join("\n");
  const candidates = HomeDispatchLaunchContextCandidatesSchema.safeParse(answer);
  if (candidates.success) return renderCandidatesText(candidates.data).join("\n");
  return json;
}

