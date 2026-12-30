import { plain } from "../../mod/pane/text.ts";
import { drawPill } from "./retro-band-draw.ts";
import { textOf, type Memory } from "./retro-band-model.ts";

/**
 * The reader: one memory in a pane beside the chat, opened by Enter or a click on its row in the band's
 * list. It shows the memory as rendered Markdown, then its evidence and the file it writes, then what to
 * do: Commit, Skip, Edit here (a tall field), or Open in the editor where this session can lend it the
 * terminal. A decision closes the pane and the band's list selects the next undecided memory. Pure: the
 * elements and the actions come in, so the markup is tested with a recorder.
 */

export const RETRO_READER_PANE = "retro-memory";
export const RETRO_READER_KEY = "retro-reader";
const K = RETRO_READER_KEY;

type Element = (props: Record<string, unknown>) => unknown;
export interface RetroReaderElements {
  Box: Element;
  Text: Element;
  Button: Element;
  Input: Element;
  Markdown: Element;
}

export interface RetroReaderActions {
  commit: () => void;
  skip: () => void;
  edit: () => void;
  stopEditing: () => void;
  /** Under one-press shortcuts: told what is in the editor, so Esc keeps it. */
  draft?: (text: string) => void;
  rewrite: (words: string) => void;
  openEditor: () => void;
}

export interface RetroReaderFrame {
  rows: number;
  editing: boolean;
  /** What the person typed in the editor and has not used yet, kept across Esc. */
  draft?: string;
  /** The editor's short name when it can take over this terminal, else null and the button is not drawn. */
  editor: string | null;
  /** Why the editor is not offered, or what the last attempt did; drawn dim. */
  note: string | null;
}

/** What the reader shows of the retro: its task and worker, and the memory's place in the review. */
export interface RetroReaderSubject {
  task: string;
  index: number;
  count: number;
  memory: Memory;
}

/** The header line: `<task> · Memory i of n`. */
export const crumbOf = (subject: Pick<RetroReaderSubject, "task" | "index" | "count">): string => `${plain(subject.task)} · Memory ${subject.index + 1} of ${subject.count}`;

export function drawRetroReader(ui: RetroReaderElements, frame: RetroReaderFrame, subject: RetroReaderSubject, actions: RetroReaderActions): unknown {
  const { memory } = subject;
  const t = (key: string, children: unknown, props: Record<string, unknown> = {}) => ui.Text({ key: `${K}:${key}`, ...props, children });
  const label = (text: string) => t(`label:${text}`, text, { dimColor: true, bold: true });
  const answer = memory.answer;
  const pill = answer && (answer.decision !== "rewrite" || answer.text)
    ? drawPill(ui, `${K}:pill`, answer.decision)
    : t("pill", "undecided", { dimColor: true });
  const yours = answer?.decision === "rewrite" && answer.text
    ? `✎ Your words${answer.via && answer.via !== "here" ? `, from ${plain(answer.via)}` : ""}. They replace the proposal.`
    : null;

  return ui.Box({
    key: K,
    flexDirection: "column",
    paddingX: 1,
    children: [
      ui.Box({
        key: `${K}:crumb`,
        justifyContent: "space-between",
        children: [t("crumb", crumbOf(subject), { dimColor: true }), pill],
      }),
      t("g1", " "),
      frame.editing
        ? ui.Box({
          key: `${K}:editing`,
          flexDirection: "column",
          children: [
            t("edit-title", memory.title, { bold: true }),
            t("g2", " "),
            ui.Input({ key: `${K}:field`, value: frame.draft ?? textOf(memory), rows: Math.max(6, Math.min(20, frame.rows - 12)), submitLabel: "use these words", autoFocus: true, ...(actions.draft ? { onInput: actions.draft } : {}), onSubmit: (words: string) => actions.rewrite(words) }),
            t("g3", " "),
            ui.Box({
              key: `${K}:edit-actions`,
              gap: 2,
              children: [ui.Button({ key: `${K}:cancel`, dimColor: true, plain: true, label: "Cancel", onPress: actions.stopEditing }), t("edit-hint", "⏎ uses these words", { dimColor: true })],
            }),
          ],
        })
        : ui.Box({
          key: `${K}:read`,
          flexDirection: "column",
          children: [
            ui.Markdown({ key: `${K}:text`, text: `# ${memory.title}\n\n${textOf(memory)}` }),
            ...(yours ? [t("yours", yours, { color: "suggestion" })] : []),
            ...(memory.evidence ? [t("g2", " "), label("EVIDENCE"), ui.Markdown({ key: `${K}:evidence`, text: memory.evidence })] : []),
            t("g3", " "),
            label("WRITES"),
            t("file", memory.file, { color: "permission" }),
            t("g4", " "),
            ui.Box({
              key: `${K}:actions`,
              gap: 2,
              flexWrap: "wrap",
              children: [
                ui.Button({ key: `${K}:commit`, variant: "primary", hotkey: "c", label: memory.labels.commit, autoFocus: true, onPress: actions.commit }),
                ui.Button({ key: `${K}:skip`, hotkey: "s", label: memory.labels.skip, onPress: actions.skip }),
                ui.Button({ key: `${K}:edit`, hotkey: "e", label: "Edit here", onPress: actions.edit }),
                ...(frame.editor ? [ui.Button({ key: `${K}:editor`, hotkey: "o", label: `Open in ${plain(frame.editor)}`, onPress: actions.openEditor })] : []),
              ],
            }),
            t("g5", " "),
            t("hint", `c commit · s skip · e edit here${frame.editor ? ` · o open in ${plain(frame.editor)}` : ""} · esc back to the list`, { dimColor: true }),
            ...(frame.note ? [t("note", plain(frame.note), { dimColor: true })] : []),
          ],
        }),
    ],
  });
}
