import { span, type PaneSpan } from "../../mod/pane/roles.ts";
import { clip, plain, wrap } from "../../mod/pane/text.ts";
import type { PaneNode } from "../../mod/pane/types.ts";
import type { HomeDispatchDecisionForm, HomeDispatchInboxItem } from "@shared/home-dispatch.ts";
import { cardColumns } from "./inbox-card.ts";

/**
 * A multi-decision review (a retro's memory review is one) answered in the pane one decision at a
 * time. Pure, like the rest of the inbox view: this file holds what a step shows and the rules for
 * when the person may send, and `inbox-controller.ts` holds the progress between redraws.
 */

/** One decision's answer so far: an option's id, the person's own words, or both. */
export interface FormAnswer {
  option?: string;
  text?: string;
}

/** The ask a form answer is for: the task, the review, and the version of the form the person read. */
export interface FormTarget {
  taskId: string;
  reviewId: string;
  revisionHash: string;
}

/** Where the person is in one form, as the controller keeps it. */
export interface FormProgress {
  revisionHash: string;
  /** Index of the decision shown. */
  step: number;
  answers: ReadonlyMap<string, FormAnswer>;
  /** The "write your own wording" field is open for the decision shown. */
  rewriting: boolean;
  /** What was typed into that field, per decision, so going back loses nothing. */
  drafts: ReadonlyMap<string, string>;
}

/** What the form's controls call back into; a subset of the pane's actions. */
export interface FormActions {
  formChoose: (form: FormTarget, decisionId: string, option: string) => void;
  formRewrite: (form: FormTarget, decisionId: string, text: string) => void | Promise<void>;
  formWriting: (form: FormTarget, open: boolean) => void;
  setFormDraft: (form: FormTarget, decisionId: string, text: string) => void;
  formStep: (form: FormTarget, delta: 1 | -1) => void;
  formSubmit: (form: FormTarget) => void | Promise<void>;
  formDismiss: (form: FormTarget) => void | Promise<void>;
}

/** The form an item carries for the pane to walk, or undefined for every other request. */
export function formOf(item: HomeDispatchInboxItem): HomeDispatchDecisionForm | undefined {
  return item.pending?.form;
}

/** Whether the decision has an answer the daemon would accept. */
export function isAnswered(answer: FormAnswer | undefined): boolean {
  return answer !== undefined && (answer.option !== undefined || (answer.text ?? "").trim() !== "");
}

/** How many of the form's decisions have an answer. */
export function answeredCount(form: HomeDispatchDecisionForm, answers: ReadonlyMap<string, FormAnswer>): number {
  return form.decisions.filter((decision) => isAnswered(answers.get(decision.id))).length;
}

/** Submit is available only once every decision has an answer. */
export function canSubmit(form: HomeDispatchDecisionForm, answers: ReadonlyMap<string, FormAnswer>): boolean {
  return answeredCount(form, answers) === form.decisions.length;
}

/**
 * The first decision whose rewrite has text typed but not applied with "Use this", or null. Such a
 * decision still holds its earlier answer, so Submit would send that and drop the new wording.
 */
export function unappliedRewrite(
  form: HomeDispatchDecisionForm,
  answers: ReadonlyMap<string, FormAnswer>,
  drafts: ReadonlyMap<string, string>,
): string | null {
  for (const decision of form.decisions) {
    const draft = drafts.get(decision.id) ?? "";
    if (draft.trim() !== "" && draft !== (answers.get(decision.id)?.text ?? "")) return decision.id;
  }
  return null;
}

/** What the form sends: every decision's answer in the form's own order. Only valid once `canSubmit`. */
export function answersToSend(form: HomeDispatchDecisionForm, answers: ReadonlyMap<string, FormAnswer>): { decisionId: string; option?: string; text?: string }[] {
  return form.decisions.map((decision) => {
    const answer = answers.get(decision.id) ?? {};
    return {
      decisionId: decision.id,
      ...(answer.option !== undefined ? { option: answer.option } : {}),
      ...((answer.text ?? "").trim() !== "" ? { text: answer.text } : {}),
    };
  });
}

/** Whether `text` holds `slug` as a whole word, not as the start or end of a longer slug. */
function containsWhole(text: string, slug: string): boolean {
  const word = (char: string | undefined): boolean => char !== undefined && /[\w-]/.test(char);
  for (let at = text.indexOf(slug); at !== -1; at = text.indexOf(slug, at + 1)) {
    if (!word(text[at - 1]) && !word(text[at + slug.length])) return true;
  }
  return false;
}

/**
 * The part of the review's body that belongs to one decision: the section under the heading that
 * names it (by the decision's id, which a retro sets to the memory's slug, or by its question),
 * through its subsections to the next heading of the same or a higher level. The whole body when no
 * heading names the decision, so the person never reads less than the review says.
 */
export function sectionFor(body: string, decision: { id: string; question: string }): string {
  const lines = body.split(/\r?\n/);
  const headings: { index: number; level: number; title: string }[] = [];
  // The open code block's fence: a block closes only with the same character, at least as long,
  // so a three-backtick line inside a four-backtick block is still code.
  let fence: { char: string; length: number } | null = null;
  lines.forEach((line, index) => {
    const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    let inCode = fence !== null;
    if (marker) {
      const run = marker[1]!;
      if (fence === null) {
        fence = { char: run[0]!, length: run.length };
        inCode = true;
      } else if (run[0] === fence.char && run.length >= fence.length && marker[2]!.trim() === "") {
        fence = null;
      }
    }
    const found = inCode ? null : /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (found) headings.push({ index, level: found[1]!.length, title: found[2]!.toLowerCase() });
  });
  const id = decision.id.toLowerCase();
  const question = decision.question.toLowerCase();
  // A whole slug only (`review-evidence` is not inside `review-evidence-needs-the-pr`), and exactly one
  // heading: an ambiguous match shows the whole review rather than another memory's text.
  const byId = headings.filter((h) => containsWhole(h.title, id));
  const matches = byId.length > 0 ? byId : headings.filter((h) => h.title !== "" && h.title === question);
  const named = matches.length === 1 ? matches[0] : undefined;
  if (!named) return body.trim();
  const next = headings.find((h) => h.index > named.index && h.level <= named.level);
  return lines.slice(named.index, next ? next.index : lines.length).join("\n").trim();
}

const text = (spans: PaneSpan[]): PaneNode => ({ kind: "text", line: { spans } });

/**
 * The form's controls under its Needs you card, one decision at a time: "Memory 1 of 3", the
 * decision's full text and evidence, a button per option under the review's own labels (the chosen
 * one marked), "Rewrite" where the decision takes words, Previous and Next, and Submit with Dismiss.
 * Submit is drawn dim, and refuses to send, until every decision has an answer.
 */
export function formNodes(
  item: HomeDispatchInboxItem,
  progress: FormProgress | undefined,
  columns: number,
  sending: boolean,
  actions: FormActions,
): PaneNode[] {
  const form = formOf(item);
  if (!form || !item.pending) return [];
  const target: FormTarget = { taskId: item.taskId, reviewId: item.pending.reviewId, revisionHash: form.revisionHash };
  const current = progress?.revisionHash === form.revisionHash ? progress : undefined;
  const step = Math.min(Math.max(current?.step ?? 0, 0), form.decisions.length - 1);
  const answers = current?.answers ?? new Map<string, FormAnswer>();
  const decision = form.decisions[step]!;
  const answer = answers.get(decision.id);
  const width = cardColumns(columns);
  const dim = sending ? { dim: true as const } : {};

  const out: PaneNode[] = [
    text([span(`Memory ${step + 1} of ${form.decisions.length}`, "strong"), span(` · ${answeredCount(form, answers)} answered`, "meta")]),
  ];
  // The decision's full text and evidence, never a summary: the person approves these words.
  for (const line of wrap(sectionFor(form.body, decision), width)) out.push(text([span(line, "plain")]));
  out.push(text([span("")]), ...wrap(decision.question, width).map((line) => text([span(line, "strong")])));

  // What each choice means, in the review's own words, above the buttons that make it.
  for (const option of decision.options) {
    if (option.detail) out.push(...wrap(`${plain(option.label)}: ${option.detail}`, width).map((line) => text([span(line, "meta")])));
  }

  decision.options.forEach((option) => {
    const chosen = answer?.option === option.id;
    out.push({
      kind: "button",
      button: {
        key: `form:${item.taskId}:${decision.id}:${option.id}`,
        label: clip(`${chosen ? "● " : "○ "}${plain(option.label)}`, width - 4),
        group: "action",
        ...dim,
        ...(chosen ? { primary: true as const } : {}),
        press: () => actions.formChoose(target, decision.id, option.id),
      },
    });
  });

  if (decision.allowsText) {
    const typed = isAnswered(answer) && answer?.option === undefined;
    out.push({
      kind: "button",
      button: {
        key: `form:${item.taskId}:${decision.id}:rewrite`,
        label: `${typed ? "● " : "○ "}Rewrite`,
        group: "action",
        ...dim,
        ...(typed ? { primary: true as const } : {}),
        press: () => actions.formWriting(target, !(current?.rewriting ?? false)),
      },
    });
    if (current?.rewriting) {
      out.push({
        kind: "input",
        input: {
          key: `form-text:${item.taskId}`,
          placeholder: sending ? "Sending…" : "Write your own wording",
          value: current.drafts.get(decision.id) ?? answer?.text ?? "",
          submitLabel: "Use this",
          onInput: (value) => actions.setFormDraft(target, decision.id, value),
          onSubmit: (value) => actions.formRewrite(target, decision.id, value),
        },
      });
    }
    if (typed) out.push(...wrap(`Your wording: ${answer!.text}`, width).map((line) => text([span(line, "ready")])));
  }

  if (step > 0) {
    out.push({ kind: "button", button: { key: `form:${item.taskId}:prev`, label: "← Previous memory", group: "action", ...dim, press: () => actions.formStep(target, -1) } });
  }
  if (step < form.decisions.length - 1) {
    out.push({ kind: "button", button: { key: `form:${item.taskId}:next`, label: "Next memory →", group: "action", ...dim, press: () => actions.formStep(target, 1) } });
  }

  const unapplied = unappliedRewrite(form, answers, current?.drafts ?? new Map());
  const ready = canSubmit(form, answers) && unapplied === null;
  const left = form.decisions.length - answeredCount(form, answers);
  if (unapplied !== null) {
    out.push(text([span(`Press "Use this" for your wording on ${plain(unapplied)}, or clear it, before submitting.`, "waiting")]));
  }
  out.push({
    kind: "button",
    button: {
      key: `form:${item.taskId}:submit`,
      label: ready ? "Submit answers" : left > 0 ? `Submit answers (${left} left to answer)` : "Submit answers (apply your wording first)",
      group: "action",
      primary: true,
      ...(sending || !ready ? { dim: true as const } : {}),
      press: () => actions.formSubmit(target),
    },
  });
  out.push({ kind: "button", button: { key: `form:${item.taskId}:dismiss`, label: "Dismiss", group: "action", ...dim, press: () => actions.formDismiss(target) } });
  return out;
}
