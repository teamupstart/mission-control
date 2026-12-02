// Preserve which parts of a composer draft came from a paste. Only the operator's own
// words can issue an implicit voice command. The original text always goes to the agent.
import { explicitAnswerCommand } from "@shared/voice-direct-answers.ts";

export interface CommandDraft {
  text: string;
  authored: string;
  command?: boolean; // A recalled command originally classified before attachment paths were appended.
}

/** Carry the paste mask across ordinary edits to an uncontrolled textarea. */
export function editCommandDraft(draft: CommandDraft | undefined, text: string): CommandDraft | undefined {
  if (!draft || !text) return undefined;
  if (text === draft.text) return draft;
  let start = 0;
  while (start < text.length && start < draft.text.length && text[start] === draft.text[start]) start++;
  let end = text.length;
  let oldEnd = draft.text.length;
  while (end > start && oldEnd > start && text[end - 1] === draft.text[oldEnd - 1]) { end--; oldEnd--; }
  const authored = draft.authored.slice(0, start) + text.slice(start, end) + draft.authored.slice(oldEnd);
  return authored === text ? undefined : { text, authored };
}

// Browser history belongs to the textarea. Undo can empty the session draft while the
// browser still holds a redo entry. Only keep recent masks for the lifetime of this field.
interface DraftHistory {
  entries: CommandDraft[];
  index: number;
}
const pasteHistory = new WeakMap<HTMLTextAreaElement, DraftHistory>();

function remember(history: DraftHistory, draft: CommandDraft) {
  const current = history.entries[history.index];
  if (current?.text === draft.text && current.authored === draft.authored) return;
  history.entries.splice(history.index + 1, Infinity, draft);
  if (history.entries.length > 64) history.entries.shift();
  history.index = history.entries.length - 1;
}

export function inputCommandDraft(draft: CommandDraft | undefined, field: HTMLTextAreaElement, event: Event): CommandDraft | undefined {
  let history = pasteHistory.get(field);
  if (!history && draft) {
    history = { entries: [draft], index: 0 };
    pasteHistory.set(field, history);
  }
  const type = (event as InputEvent).inputType;
  if (history && (type === "historyUndo" || type === "historyRedo")) {
    const step = type === "historyUndo" ? -1 : 1;
    for (let i = history.index + step; i >= 0 && i < history.entries.length; i += step) {
      if (history.entries[i]!.text === field.value) {
        history.index = i;
        return history.entries[i];
      }
    }
    // Browser undo groups can extend past our retained snapshots.
    history.index = step < 0 ? -1 : history.entries.length;
    return recalledCommandDraft(field.value, false);
  }
  const next = editCommandDraft(draft, field.value);
  if (history) remember(history, next ?? { text: field.value, authored: field.value });
  return next;
}

export function pastedCommandDraft(draft: CommandDraft | undefined, field: HTMLTextAreaElement, pasted: string): CommandDraft | undefined {
  if (!pasted) return draft;
  const value = field.value;
  const authored = editCommandDraft(draft, value)?.authored ?? value;
  const { selectionStart: start, selectionEnd: end } = field;
  const insertion = pasted.replace(/\r\n?/gu, "\n");
  const next = {
    text: value.slice(0, start) + insertion + value.slice(end),
    authored: authored.slice(0, start) + insertion.replace(/[^\n]/g, " ") + authored.slice(end),
  };
  const history = pasteHistory.get(field) ?? { entries: [], index: -1 };
  remember(history, { text: value, authored });
  remember(history, next);
  pasteHistory.set(field, history);
  return next;
}

export function recalledCommandDraft(text: string, command?: boolean): CommandDraft | undefined {
  if (command === true) return { text, authored: text, command };
  return command === false ? { text, authored: text.replace(/[^\n]/g, " ") } : undefined;
}

/** Text-derived intent can differ from the delivered string after paste, trimming or attachments. */
export function composerAnswerCommand(text: string, draft: CommandDraft | undefined, delivered = text.trim()): boolean | undefined {
  if (draft?.text === text && draft.command !== undefined) return draft.command;
  const authored = editCommandDraft(draft, text)?.authored ?? text;
  // Sending can trim leading indentation or append attachment paths. Decide whether the
  // operator actually wrote a command before either transformation.
  const eligible = explicitAnswerCommand(text) && explicitAnswerCommand(authored);
  return eligible === explicitAnswerCommand(delivered) ? undefined : eligible;
}
