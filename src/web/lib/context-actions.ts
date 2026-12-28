import { WORKSPACE_PATH_CLASS } from "./rehypeWorkspacePaths.ts";

export type ContextTier = "item" | "container";

export interface ContextPoint {
  x: number;
  y: number;
}

export interface ContextAction {
  /** Stable inside one target. The resolver may return the same id from two tiers. */
  id: string;
  label: string;
  hint?: string;
  /** Two actions dedupe only when both this discriminant and `payload` agree. */
  kind: string;
  payload: string;
  tier?: ContextTier;
  /** The action deliberately restores or moves focus itself. */
  managesFocus?: boolean;
  run: () => void | Promise<void>;
}

export interface ContextTargetMatch {
  element: Element;
  value?: unknown;
}

/**
 * One entry in the global target registry.
 *
 * Registry order is significant inside a tier: only the first matching item target and the
 * first matching container target contribute actions. New surfaces extend this registry rather
 * than installing their own `contextmenu` listeners.
 */
export interface ContextTarget {
  id: string;
  tier: ContextTier;
  match: (el: Element, ctx: ContextInfo) => ContextTargetMatch | null;
  actions: (match: ContextTargetMatch, ctx: ContextInfo) => ContextAction[];
}

export interface ContextInfo {
  /** The live selection scoped by the host to this invocation target, or an empty string. */
  selection: string;
  /** Present for pointer invocation. Keyboard invocation has no caret point to inspect. */
  point?: ContextPoint;
  /** Copy through the app-wide feedback controller. False means the write was refused. */
  copy: (text: string) => Promise<boolean>;
  readClipboard: () => Promise<string>;
  openExternal: (href: string) => Promise<void>;
  announce: (message: string, tone?: "ok" | "error") => void;
  /** Open the anchored Work stream Move picker for one task (Views 06 & 11). */
  openMoveWorkStream?: (req: {
    taskId: string;
    currentStreamId: string | null;
    anchor: ContextPoint;
  }) => void;
}

interface TextFieldSnapshot {
  field: HTMLInputElement | HTMLTextAreaElement;
  value: string;
  start: number;
  end: number;
  selected: string;
}

interface LinkSnapshot {
  href: string;
  text: string;
}

const URL_RE = /\bhttps?:\/\/[^\s<>"]+/g;
const URL_TRAILING_PUNCTUATION = new Set([".", ",", ";", ":", "!", "?", "\u2019", "'"]);
const URL_DELIMITER_PAIRS = [["(", ")"], ["[", "]"], ["{", "}"]] as const;
const MAX_ACTIONS = 6;

function urlCandidate(raw: string): string | null {
  const delimiters = URL_DELIMITER_PAIRS.map(
    ([opening, closing]) => ({ opening, closing, openingCount: 0, closingCount: 0 }),
  );
  for (const character of raw) {
    for (const delimiter of delimiters) {
      if (character === delimiter.opening) delimiter.openingCount += 1;
      if (character === delimiter.closing) delimiter.closingCount += 1;
    }
  }

  let end = raw.length;
  while (end > 0) {
    const character = raw.charAt(end - 1);
    if (URL_TRAILING_PUNCTUATION.has(character)) {
      end -= 1;
      continue;
    }
    const delimiter = delimiters.find((item) => item.closing === character);
    if (delimiter && delimiter.closingCount > delimiter.openingCount) {
      delimiter.closingCount -= 1;
      end -= 1;
      continue;
    }
    break;
  }

  const candidate = raw.slice(0, end);
  try {
    const parsed = new URL(candidate);
    return /^https?:$/.test(parsed.protocol) && parsed.hostname ? candidate : null;
  } catch {
    return null;
  }
}

function textFieldAt(el: Element): TextFieldSnapshot | null {
  const field = el.closest<HTMLInputElement | HTMLTextAreaElement>("textarea, input");
  if (!field) return null;
  // Checkbox, radio, button and other non-text inputs expose null selection offsets. They are
  // controls, but not text fields, and offering Paste against them would be a lie.
  if (typeof field.selectionStart !== "number" || typeof field.selectionEnd !== "number") {
    return null;
  }
  const start = Math.min(field.selectionStart, field.selectionEnd);
  const end = Math.max(field.selectionStart, field.selectionEnd);
  return { field, value: field.value, start, end, selected: field.value.slice(start, end) };
}

type LegacyCaretDocument = Document & {
  caretRangeFromPoint?: (x: number, y: number) => Range | null;
};

/** A URL-shaped run in the text node under a pointer, and only when the caret is inside it. */
export function urlAtPoint(document: Document, point: ContextPoint): string | null {
  let node: Node | null = null;
  let offset = 0;
  const position = document.caretPositionFromPoint?.(point.x, point.y);
  if (position) {
    node = position.offsetNode;
    offset = position.offset;
  } else {
    const range = (document as LegacyCaretDocument).caretRangeFromPoint?.(point.x, point.y);
    if (range) {
      node = range.startContainer;
      offset = range.startOffset;
    }
  }
  if (!node || node.nodeType !== 3) return null;
  const text = node.textContent ?? "";
  URL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = URL_RE.exec(text))) {
    const start = match.index;
    const candidate = urlCandidate(match[0]);
    if (!candidate) continue;
    const end = start + candidate.length;
    if (offset >= start && offset < end) return candidate;
  }
  return null;
}

function linkAt(el: Element, ctx: ContextInfo): LinkSnapshot | null {
  const anchor = el.closest<HTMLAnchorElement>("a[href]");
  if (anchor && !anchor.classList.contains(WORKSPACE_PATH_CLASS)) {
    const href = anchor.getAttribute("href")?.trim() ?? "";
    if (/^https?:\/\//i.test(href)) {
      return { href, text: (anchor.textContent ?? "").trim() };
    }
  }
  const document = el.ownerDocument;
  const href = document && ctx.point ? urlAtPoint(document, ctx.point) : null;
  return href ? { href, text: href } : null;
}

function quoteBlock(text: string): string {
  return `${text.split("\n").map((line) => `> ${line}`).join("\n")}\n\n`;
}

function fieldMutationIsCurrent(snapshot: TextFieldSnapshot): boolean {
  const field = snapshot.field;
  return field.isConnected
    && !field.disabled
    && !field.readOnly
    && field.value === snapshot.value
    && field.selectionStart === snapshot.start
    && field.selectionEnd === snapshot.end;
}

function reportStaleFieldMutation(
  snapshot: TextFieldSnapshot,
  ctx: ContextInfo,
  operation: "cut" | "paste",
): void {
  if (snapshot.field.isConnected) {
    ctx.announce(
      operation === "cut"
        ? "Field changed before cut. Nothing was removed."
        : "Field changed before paste. Nothing was pasted.",
      "error",
    );
  }
}

function setFieldSelection(snapshot: TextFieldSnapshot): void {
  snapshot.field.focus({ preventScroll: true });
  snapshot.field.setSelectionRange(snapshot.start, snapshot.end);
}

/**
 * Replace the captured field range in a way React's controlled inputs observe.
 *
 * Calling the prototype setter leaves React's value tracker holding the old value, so the
 * bubbling input event is a real change rather than an event React discards as already seen.
 */
function replaceFieldRange(snapshot: TextFieldSnapshot, replacement: string): void {
  const field = snapshot.field;
  const next = field.value.slice(0, snapshot.start) + replacement + field.value.slice(snapshot.end);
  const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value");
  if (descriptor?.set) descriptor.set.call(field, next);
  else field.value = next;
  const caret = snapshot.start + replacement.length;
  field.focus({ preventScroll: true });
  field.setSelectionRange(caret, caret);
  const InputEventCtor = field.ownerDocument?.defaultView?.InputEvent;
  const event = InputEventCtor
    ? new InputEventCtor("input", {
      bubbles: true,
      composed: true,
      data: replacement,
      inputType: replacement ? "insertText" : "deleteByCut",
    })
    : new Event("input", { bubbles: true, composed: true });
  field.dispatchEvent(event);
}

function copyAction(
  id: string,
  label: string,
  payload: string,
  ctx: ContextInfo,
  hint?: string,
): ContextAction {
  return {
    id,
    label,
    ...(hint ? { hint } : {}),
    kind: "copy",
    payload,
    run: async () => { await ctx.copy(payload); },
  };
}

function textFieldActions(snapshot: TextFieldSnapshot, ctx: ContextInfo): ContextAction[] {
  const actions: ContextAction[] = [];
  if (snapshot.selected.trim()) {
    if (!snapshot.field.disabled && !snapshot.field.readOnly) {
      actions.push({
        id: "field.cut",
        label: "Cut",
        hint: "selection",
        kind: "cut",
        payload: snapshot.selected,
        managesFocus: true,
        run: async () => {
          const copied = await ctx.copy(snapshot.selected);
          if (!fieldMutationIsCurrent(snapshot)) {
            reportStaleFieldMutation(snapshot, ctx, "cut");
            return;
          }
          if (copied) replaceFieldRange(snapshot, "");
          else setFieldSelection(snapshot);
        },
      });
    }
    actions.push(copyAction("field.copy", "Copy", snapshot.selected, ctx, "selection"));
  }
  if (snapshot.field.disabled || snapshot.field.readOnly) return actions;

  const paste = (asQuote: boolean): ContextAction => ({
    id: asQuote ? "field.paste-quote" : "field.paste",
    label: asQuote ? "Paste as quote" : "Paste",
    hint: asQuote ? "> text" : "⌘V",
    kind: asQuote ? "paste-quote" : "paste",
    payload: "",
    managesFocus: true,
    run: async () => {
      try {
        const text = await ctx.readClipboard();
        if (!fieldMutationIsCurrent(snapshot)) {
          reportStaleFieldMutation(snapshot, ctx, "paste");
          return;
        }
        if (!text) {
          setFieldSelection(snapshot);
          ctx.announce("Clipboard is empty");
          return;
        }
        replaceFieldRange(snapshot, asQuote ? quoteBlock(text) : text);
        ctx.announce(asQuote ? "Pasted as quote" : "Pasted", "ok");
      } catch {
        if (!fieldMutationIsCurrent(snapshot)) {
          reportStaleFieldMutation(snapshot, ctx, "paste");
          return;
        }
        setFieldSelection(snapshot);
        ctx.announce("Paste needs clipboard permission. Press ⌘V instead.", "error");
      }
    },
  });
  actions.push(paste(false), paste(true));
  return actions;
}

function linkActions(link: LinkSnapshot, ctx: ContextInfo): ContextAction[] {
  // The host has already scoped a pointer selection to its click or a keyboard selection to
  // the focused target, so any selection that reaches this item is safe to prefer over text.
  const copyPayload = ctx.selection || link.text;
  const actions: ContextAction[] = [];
  // The precise Copy URL label wins when a bare autolink would otherwise produce two
  // byte-identical writes. A worded link still offers both real choices.
  if (copyPayload.trim() && copyPayload !== link.href) {
    actions.push(copyAction(
      "link.copy",
      "Copy",
      copyPayload,
      ctx,
      ctx.selection ? "selection" : "link text",
    ));
  }
  actions.push(copyAction("link.copy-url", "Copy URL", link.href, ctx));
  actions.push({
    id: "link.open",
    label: "Open link",
    hint: "↗",
    kind: "open",
    payload: link.href,
    run: async () => { await ctx.openExternal(link.href); },
  });
  return actions;
}

export const CONTEXT_TARGETS: readonly ContextTarget[] = [
  {
    id: "text-field",
    tier: "item",
    match: (el) => {
      const value = textFieldAt(el);
      return value ? { element: value.field, value } : null;
    },
    actions: (match, ctx) => textFieldActions(match.value as TextFieldSnapshot, ctx),
  },
  {
    id: "external-link",
    tier: "item",
    match: (el, ctx) => {
      const value = linkAt(el, ctx);
      return value ? { element: el, value } : null;
    },
    actions: (match, ctx) => linkActions(match.value as LinkSnapshot, ctx),
  },
  {
    id: "work-stream-task",
    tier: "item",
    match: (el, ctx) => {
      if (!ctx.openMoveWorkStream) return null;
      const host = el.closest("[data-work-stream-task-id]");
      const taskId = host?.getAttribute("data-work-stream-task-id");
      if (!host || !taskId) return null;
      const rawStreamId = host.getAttribute("data-work-stream-id") ?? "";
      return {
        element: host,
        value: { taskId, currentStreamId: rawStreamId || null },
      };
    },
    actions: (match, ctx) => {
      const { taskId, currentStreamId } = match.value as {
        taskId: string;
        currentStreamId: string | null;
      };
      return [
        {
          id: "work-stream.move",
          label: "Move to work stream…",
          kind: "work-stream-move",
          payload: taskId,
          managesFocus: true,
          run: () => {
            const rect = match.element.getBoundingClientRect();
            const anchor = ctx.point ?? {
              x: rect.left + Math.min(24, Math.max(0, rect.width / 2)),
              y: rect.bottom + 4,
            };
            ctx.openMoveWorkStream?.({ taskId, currentStreamId, anchor });
          },
        },
      ];
    },
  },
  {
    id: "selection",
    tier: "container",
    match: (el, ctx) => ctx.selection.trim() ? { element: el } : null,
    actions: (_match, ctx) => [
      copyAction("selection.copy", "Copy", ctx.selection, ctx, "selection"),
    ],
  },
];

/**
 * Resolve at most one target per tier, item before container, then collapse byte-identical
 * operations. The cap is applied last so registry order remains the menu's priority order.
 */
export function resolveContextActions(
  el: Element,
  ctx: ContextInfo,
  registry: readonly ContextTarget[] = CONTEXT_TARGETS,
): ContextAction[] {
  const candidates: ContextAction[] = [];
  for (const tier of ["item", "container"] as const) {
    for (const target of registry) {
      if (target.tier !== tier) continue;
      const match = target.match(el, ctx);
      if (!match) continue;
      candidates.push(...target.actions(match, ctx).map((action) => ({ ...action, tier })));
      break;
    }
  }

  const seen = new Set<string>();
  return candidates.filter((action) => {
    const key = `${action.kind}\u0000${action.payload}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, MAX_ACTIONS);
}
