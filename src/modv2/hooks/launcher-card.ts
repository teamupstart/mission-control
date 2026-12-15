import type { BoxProps, ButtonProps, ElementConstructor, PluginState, RenderChildren, ShapedValue, TextProps } from "claude-code";
import type { DispatchIntent } from "@shared/home-dispatch.ts";
import { TASK_KIND_INFO } from "@shared/task.ts";
import type { TaskKind } from "@shared/types.ts";
import { PROPOSAL_PREFIX, confirmCodeFrom, proposalFrom } from "./launcher-tool.ts";

/**
 * The transcript row for a `start_dispatch` call: a short sentence in place of the generic MCP row
 * that dumps the brief and context inline. Display only. It never changes the call, its input or its
 * result; anything it cannot read confidently draws nothing (`cardModel` answers `null`), and the
 * caller then passes the row on unchanged, so a display bug cannot hide a real dispatch.
 *
 * The confirming call carries only a code, so the first call's facts (kind, title, intent, repository,
 * After work) are recorded by code in `CardState` when the tool runs, and looked up when the row draws.
 * The tool's own answer stays plain text: nothing here parses it, bar the one fixed prefix that says a
 * row is a proposal when the record is gone (a resumed transcript).
 *
 * The kind's name, accent and blurb come from `TASK_KIND_INFO`, the same source the banner and the
 * dashboard draw from. The launcher menu's `KIND_WORDING` is a verb phrase ("Scout it out") for a menu
 * row, not a noun for a sentence, so it is not used here.
 */

type Stored = ShapedValue<PluginState["mission-controller"]["dispatch-card"]>;

/** What a first call recorded about the proposal it made. The stored shape, with `kind` and `intent` narrowed. */
export type ProposalRecord = Omit<Stored["proposals"][string], "kind" | "intent"> & { kind: TaskKind; intent: DispatchIntent };

/** What one call to the tool turned out to be, by its `tool_use_id`. */
export type CallRecord = Stored["calls"][string];

/** The plugin state the row reads: proposals by code, calls by id, and the rows whose brief is open. */
export type CardState = Omit<Stored, "proposals"> & { proposals: Record<string, ProposalRecord> };

/** The atom holds the stored shape; every record in it was written through `withProposal`, so its kinds are task kinds. */
export const cardStateOf = (stored: Stored): CardState => stored as CardState;

export const EMPTY_CARD_STATE: CardState = { proposals: {}, calls: {}, open: [] };

/** Records kept, so a long session does not grow the state without end. */
export const KEEP = 40;

function capped<T>(record: Readonly<Record<string, T>>, key: string, value: T): Record<string, T> {
  const next = { ...record, [key]: value };
  const keys = Object.keys(next);
  for (const old of keys.slice(0, Math.max(0, keys.length - KEEP))) delete next[old];
  return next;
}

export const withProposal = (state: CardState, code: string, proposal: ProposalRecord): CardState => ({ ...state, proposals: capped(state.proposals, code, proposal) });
export const withCall = (state: CardState, toolUseId: string, call: CallRecord): CardState => ({ ...state, calls: capped(state.calls, toolUseId, call) });
export const withToggled = (state: CardState, toolUseId: string): CardState => ({
  ...state,
  open: state.open.includes(toolUseId) ? state.open.filter((id) => id !== toolUseId) : [...state.open, toolUseId].slice(-KEEP),
});

/** The brief preview is cut at about this many characters. */
export const BRIEF_PREVIEW_CHARS = 100;
const TITLE_CHARS = 80;
const REASON_CHARS = 200;
export const DETAILS_LABEL = "Details for the agent";
export const SHOW_BRIEF = "Show full brief";
export const HIDE_BRIEF = "Hide full brief";
export const NOT_CREATED_YET = "Nothing created yet";

/** What a row draws: the sentence, a muted line, and the brief with the context it hides. */
export interface CardModel {
  kind: TaskKind | null;
  /** The kind's dashboard accent, or `null` when the kind is not known. */
  accent: string | null;
  sentence: string;
  detail: string | null;
  /** One line of the brief, cut at `BRIEF_PREVIEW_CHARS`; first call only. */
  preview: string | null;
  /** The brief in full, shown with the toggle; `null` when the preview already holds it all and nothing else hides. */
  full: string | null;
  /** The context, shown only with the toggle, under `DETAILS_LABEL`. */
  context: string | null;
}

/** The parts of a `ToolUse` render the card reads. */
export interface ToolRow {
  toolUseId: string;
  input: unknown;
  output: unknown;
  isRunning: boolean;
  isErrored: boolean;
  isExpanded: boolean;
  /** An abort ended the call: Claude Code draws that row, whatever outcome the tool recorded before it. */
  isInterrupted?: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const oneLine = (value: string): string => value.replace(/\s+/g, " ").trim();
const clip = (value: string, max: number): string => (value.length > max ? `${value.slice(0, max - 1).trimEnd()}…` : value);
const titled = (title: string | null): string => (title === null ? "" : `: ${title}`);

function titleFrom(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const line = oneLine(value);
  return line === "" ? null : clip(line, TITLE_CHARS);
}

/** What the model read as the answer: the text itself, or nothing readable. */
function answerText(output: unknown): string | null {
  if (typeof output === "string") return output.trim() === "" ? null : output;
  if (isRecord(output) && typeof output.text === "string") return output.text.trim() === "" ? null : output.text;
  if (Array.isArray(output)) {
    const parts = output.flatMap((part) => (isRecord(part) && typeof part.text === "string" ? [part.text] : []));
    return parts.length > 0 ? parts.join("\n") : null;
  }
  return null;
}

function reasonFrom(line: string | null): string {
  return line === null ? "Mission Control did not say why" : clip(oneLine(line), REASON_CHARS);
}

function failed(kind: TaskKind | null, reason: string): string {
  return `Could not start the ${kind === null ? "" : `${TASK_KIND_INFO[kind].label} `}task: ${reason}`;
}

/** The title on a failed row's muted line, so the person still sees which task it was. */
const failedDetail = (title: string | null): string | null => (title === null ? null : `Task${titled(title)}`);

function look(kind: TaskKind | null): Pick<CardModel, "kind" | "accent"> {
  return { kind, accent: kind === null ? null : TASK_KIND_INFO[kind].accent };
}

function proposedDetail(rec: Partial<ProposalRecord> | null, kind: TaskKind): string {
  return [NOT_CREATED_YET, rec?.repo ? `Repository: ${rec.repo}` : rec ? "Repository: none chosen, say which one" : null, rec?.afterWork ? `After work: ${rec.afterWork}` : null, TASK_KIND_INFO[kind].blurb]
    .filter((part): part is string => part !== null)
    .join(" · ");
}

function briefParts(input: Record<string, unknown>): Pick<CardModel, "preview" | "full" | "context"> {
  const brief = typeof input.brief === "string" ? oneLine(input.brief) : "";
  const context = typeof input.context === "string" && input.context.trim() !== "" ? input.context.trim() : null;
  const preview = brief === "" ? null : clip(brief, BRIEF_PREVIEW_CHARS);
  const fullBrief = typeof input.brief === "string" ? input.brief.trim() : "";
  // The full brief is offered whenever the preview is not it: cut short, or its line breaks flattened.
  return { preview, full: fullBrief !== preview || context !== null ? fullBrief : null, context };
}

/**
 * The card for a row, or `null` to leave the row as it is: ctrl+o and `--verbose` (`isExpanded`), and
 * any call whose input or answer is not what this reads. Never throws on odd input.
 */
export function cardModel(row: ToolRow, state: CardState): CardModel | null {
  if (row.isExpanded || row.isInterrupted === true || row.toolUseId === "" || !isRecord(row.input)) return null;
  const input = row.input;
  const code = confirmCodeFrom(input);
  return code === undefined ? firstCall(row, input, state) : confirmCall(row, code, state);
}

function firstCall(row: ToolRow, input: Record<string, unknown>, state: CardState): CardModel | null {
  const asked = proposalFrom(input);
  if (asked === null) return null;
  const call = state.calls[row.toolUseId];
  const recorded = call?.type === "proposed" ? state.proposals[call.code] : undefined;
  // The kind the proposal resolved to wins over the model's choice; the input is the fallback.
  const kind = recorded?.kind ?? asked.kind;
  const title = recorded ? recorded.title : titleFrom(input.title);
  const intent = recorded?.intent ?? asked.when;
  const parts = briefParts(input);
  const answer = answerText(row.output);

  if (row.isErrored) return { ...look(kind), sentence: failed(kind, reasonFrom(answer)), detail: failedDetail(title), ...parts };
  if (row.isRunning) return { ...look(kind), sentence: `Preparing a ${TASK_KIND_INFO[kind].label} task${titled(title)}`, detail: TASK_KIND_INFO[kind].blurb, ...parts };
  if (call?.type === "refused") return { ...look(kind), sentence: failed(kind, reasonFrom(call.line)), detail: failedDetail(title), ...parts };
  // No record (a resumed transcript): the fixed opening of a proposal says this is one.
  if (recorded === undefined && !(answer?.startsWith(PROPOSAL_PREFIX) ?? false)) return null;
  // A proposal outside any repository names none: it cannot start or be saved until one is chosen.
  const needsRepo = recorded !== undefined && recorded.repo === null;
  const when = needsRepo ? `Needs a repository before it can ${intent === "backlog" ? "be saved" : "start"}.` : intent === "backlog" ? "Will be saved to the backlog." : "Starts now.";
  return {
    ...look(kind),
    sentence: `Proposed a ${TASK_KIND_INFO[kind].label} task${titled(title)}. ${when} Waiting for your go-ahead.`,
    detail: proposedDetail(recorded ?? null, kind),
    ...parts,
  };
}

function confirmCall(row: ToolRow, code: string, state: CardState): CardModel | null {
  const proposal = state.proposals[code];
  const none = { preview: null, full: null, context: null };
  const call = state.calls[row.toolUseId];
  const kind = proposal?.kind ?? null;
  const title = proposal?.title ?? null;
  const answer = answerText(row.output);
  if (row.isErrored) return { ...look(kind), sentence: failed(kind, reasonFrom(answer)), detail: failedDetail(title), ...none };
  if (proposal === undefined) return null;
  const label = TASK_KIND_INFO[proposal.kind].label;
  const place = [proposal.repo ? `Repository: ${proposal.repo}` : null, proposal.afterWork ? `After work: ${proposal.afterWork}` : null].filter((part): part is string => part !== null);
  const detail = place.length > 0 ? place.join(" · ") : null;
  if (row.isRunning) {
    return { ...look(proposal.kind), sentence: proposal.intent === "backlog" ? `Saving your ${label} task to the backlog...` : `Starting your ${label} task...`, detail, ...none };
  }
  if (call === undefined || call.type === "proposed") return null;
  if (call.type === "refused" || !call.ok) return { ...look(proposal.kind), sentence: failed(proposal.kind, reasonFrom(call.line)), detail: failedDetail(proposal.title), ...none };
  // Filed is not started: a task the daemon saved but could not start says so, and why, from its own receipt.
  if (proposal.intent !== "backlog" && !call.started) {
    return { ...look(proposal.kind), sentence: `Saved ${label} task${titled(proposal.title)}. It did not start.`, detail: reasonFrom(call.line), ...none };
  }
  const sentence = proposal.intent === "backlog" ? `Saved to the backlog${titled(proposal.title)}` : `Started ${label} task${titled(proposal.title)}`;
  return { ...look(proposal.kind), sentence, detail, ...none };
}

type Element<P> = ElementConstructor<P>;

export interface CardElements {
  Box: Element<BoxProps>;
  Text: Element<TextProps>;
  /** Absent on a surface without buttons: the brief then stays collapsed. */
  Button?: Element<ButtonProps>;
}

/** The row: a kind-colored mark and the sentence, a muted line, the brief and its toggle. */
export function drawCard(els: CardElements, model: CardModel, open: boolean, onToggle: () => void): unknown {
  const lines: RenderChildren[] = [
    els.Text({ children: [els.Text({ color: model.accent ?? undefined, children: "■ " }), els.Text({ bold: true, children: model.sentence })],
    }),
  ];
  if (model.detail !== null) lines.push(els.Text({ dimColor: true, children: model.detail }));
  const toggle = model.full !== null && els.Button !== undefined;
  const shown = open && toggle;
  if (model.preview !== null && !shown) lines.push(els.Text({ dimColor: true, children: model.preview }));
  if (shown && model.full !== null) {
    lines.push(els.Text({ dimColor: true, children: model.full }));
    if (model.context !== null) {
      lines.push(els.Text({ bold: true, dimColor: true, children: DETAILS_LABEL }));
      lines.push(els.Text({ dimColor: true, children: model.context }));
    }
  }
  if (toggle) lines.push(els.Button!({ key: "card-toggle", label: open ? HIDE_BRIEF : SHOW_BRIEF, onPress: onToggle }));
  return els.Box({ key: "start-dispatch-card", flexDirection: "column", children: lines });
}
