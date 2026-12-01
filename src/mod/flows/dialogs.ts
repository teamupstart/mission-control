import { MORE_OPTION, type DispatchOption } from "@shared/dispatch-options.ts";
import type { HomeDispatchOptionsResponse } from "@shared/home-dispatch.ts";
import type { ModHost } from "../host.ts";

type Asker = Pick<ModHost, "ask">;
type Question = HomeDispatchOptionsResponse["questions"][number];

/** What the person did with one question, whatever its pages. */
export type Picked =
  | { kind: "pick"; value: string; label: string }
  /** Text typed under Other. */
  | { kind: "other"; text: string }
  /** The mod's own Back option: the previous step, with every answer kept. Never Esc. */
  | { kind: "back" }
  | { kind: "dismissed" };

/** The mod-owned option appended last to every dialog after the first. Esc stays "leave the flow". */
export const BACK_LABEL = "Back";
const BACK_OPTION = { label: BACK_LABEL, description: "Return to the previous question" } as const;
/** What a text question came to when the person chose Back. */
export const BACK = Symbol("back");

/** The consecutive pages the daemon built for one question, or none when it did not ask it. */
export function pagesOf(questions: readonly Question[], id: Question["id"]): Question[] {
  return questions.filter((question) => question.id === id);
}

/** The dialog tool takes at most this many options per question, Back and More... included. */
export const MAX_DIALOG_OPTIONS = 4;

/**
 * The pages to show for a question. Without Back they are the daemon's own. With Back, a daemon page
 * of four leaves no room for it under the dialog tool's limit, so the same options are dealt out again
 * in the same order and wording, as many to a page as leave room for `More...` and Back. Nothing is
 * reordered, reworded, added or dropped; only where the page breaks moves.
 */
function pagesToShow(pages: readonly Question[], back: boolean): Question[] {
  const first = pages[0];
  if (!back || !first) return [...pages];
  // A single page of four has no `More...` of its own, and the re-dealt pages need one.
  const more = pages.flatMap((page) => page.options).find((option) => option.value === "more") ?? MORE_OPTION;
  const options = pages.flatMap((page) => page.options).filter((option) => option.value !== "more");
  const dealt: Question[] = [];
  const distinct = (list: readonly DispatchOption[]) => new Set(list.map((option) => option.label)).size === list.length;
  let rest = options;
  // The last page holds Back and up to three; every earlier one holds `More...`, Back and up to two. A page
  // never holds two options with one label (the dialog answers by label), so it ends early before a repeat.
  while (rest.length > MAX_DIALOG_OPTIONS - 1 || !distinct(rest)) {
    const take: DispatchOption[] = [];
    for (const option of rest) {
      if (take.length === MAX_DIALOG_OPTIONS - 2 || take.some((taken) => taken.label === option.label)) break;
      take.push(option);
    }
    dealt.push({ ...first, options: [...take, more] });
    rest = rest.slice(take.length);
  }
  dealt.push({ ...first, options: rest });
  return dealt;
}

/**
 * Shows a question's pages as the daemon built them, word for word and in its order (7.5, 7.11).
 * `More...` moves to the next page and anything else ends the question. The mod never reorders
 * or rewords an option. With `back`, the mod's Back is appended to every page and the pages are dealt
 * out again so none passes the dialog tool's four options (see `pagesToShow`).
 */
export async function askPages(host: Asker, pages: readonly Question[], session?: { live?: () => boolean }, back = false): Promise<Picked> {
  // A daemon option that already says "Back" keeps its meaning and no mod Back is added.
  const withBack = back && !pages.some((page) => page.options.some((option: DispatchOption) => option.label === BACK_LABEL));
  for (const page of pagesToShow(pages, withBack)) {
    const answer = await host.ask({
      header: page.header,
      question: page.question,
      options: [
        ...page.options.map((option: DispatchOption) => ({
          label: option.label,
          ...(option.description === undefined ? {} : { description: option.description }),
        })),
        ...(withBack ? [BACK_OPTION] : []),
      ],
    });
    if (answer.kind === "dismissed") return { kind: "dismissed" };
    if (answer.kind === "other") return { kind: "other", text: answer.text };
    // Back leaves the whole question, from any of its More... pages.
    if (withBack && answer.label === BACK_LABEL) return { kind: "back" };
    const chosen = page.options.find((option) => option.label === answer.label);
    if (!chosen) return { kind: "dismissed" };
    // `More...` may be answered after the session ended: no further page is opened for a session that is gone.
    if (chosen.value === "more") {
      if (session?.live && !session.live()) return { kind: "dismissed" };
      continue;
    }
    return { kind: "pick", value: chosen.value, label: chosen.label };
  }
  return { kind: "dismissed" };
}

export const TEXT_CANCEL_LABEL = "Cancel";
export const TEXT_POINTER_LABEL = "Type it under Other";
/** Said before the question again when the person picked the pointer instead of typing. */
export const TEXT_POINTER_HINT = "Type your answer in the Other field below.";
/**
 * How many times one text question is shown in all. Picking the pointer asks again, so a person
 * who clicked it is not cancelled; the bound keeps a surface that answers on its own from looping.
 */
const TEXT_ASKS = 3;

export interface TextOptions {
  /** Append the mod's Back option. */
  back?: boolean;
  /** An earlier answer to this question: offered as one pick so nothing is retyped. */
  keep?: string;
}

const KEEP_LABEL = "Keep what I typed";
const clip = (text: string): string => (text.length > 80 ? `${text.slice(0, 77)}...` : text);

/**
 * Asks for a line of text under the dialog's Other field. The dialog needs at least two choices, so
 * it offers Cancel and a pointer to the Other field. Picking the pointer is not an answer and not a
 * cancel: the question is asked again with a hint. `undefined` means the person cancelled, dismissed
 * the dialog, typed nothing, kept picking the pointer, or the session ended between asks. `BACK`
 * means they chose the mod's Back option; `keep` offers an earlier answer as a pick.
 */
export async function askTextWith(
  host: Asker,
  header: string,
  question: string,
  session?: { live?: () => boolean },
  options: TextOptions = {},
): Promise<string | undefined | typeof BACK> {
  const keep = options.keep !== undefined && options.keep.trim() !== "" ? options.keep : undefined;
  for (let asked = 0; asked < TEXT_ASKS; asked += 1) {
    // No second dialog for a session that ended under the first.
    if (asked > 0 && session?.live && !session.live()) return undefined;
    const answer = await host.ask({
      header,
      question: asked === 0 ? question : `${TEXT_POINTER_HINT} ${question}`,
      options: [
        { label: TEXT_CANCEL_LABEL, description: "Do not dispatch" },
        { label: TEXT_POINTER_LABEL },
        ...(keep === undefined ? [] : [{ label: KEEP_LABEL, description: clip(keep) }]),
        ...(options.back ? [BACK_OPTION] : []),
      ],
    });
    if (answer.kind === "other") return answer.text.trim() === "" ? undefined : answer.text;
    if (answer.kind === "pick" && options.back && answer.label === BACK_LABEL) return BACK;
    if (answer.kind === "pick" && keep !== undefined && answer.label === KEEP_LABEL) return keep;
    if (answer.kind !== "pick" || answer.label !== TEXT_POINTER_LABEL) return undefined;
  }
  return undefined;
}

/** `askTextWith` for a question with no Back: `undefined` is every way of not answering. */
export async function askText(
  host: Asker,
  header: string,
  question: string,
  session?: { live?: () => boolean },
): Promise<string | undefined> {
  const answer = await askTextWith(host, header, question, session);
  return answer === BACK ? undefined : answer;
}
