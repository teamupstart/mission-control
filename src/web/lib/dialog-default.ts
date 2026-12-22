/**
 * What Cmd+Enter (or Ctrl+Enter) can press in a dialog, in one place. `Overlay` performs the
 * shortcut, and the inbox's split view watches for the same presses to move on after a submit, so
 * both read the rule from here rather than each keeping a copy of it.
 *
 * Two kinds of button answer the shortcut:
 * - a dialog default: `data-dialog-default`, or a native form's submit button;
 * - a field's own button: a text field carrying `data-dialog-default-button="<id>"` hands its
 *   Cmd+Enter to the button with that id while it has focus (a reply box and its Send reply),
 *   ahead of the dialog's default. That button is never a dialog default itself.
 */

/** A dialog default: what Cmd+Enter presses when no focused field names a button of its own. */
export const DIALOG_DEFAULT_SELECTOR = 'button[data-dialog-default], button[type="submit"]';

/**
 * For a button that is NOT the dialog's default right now but whose click is still a press the split
 * inbox must see (a conversation card's Mark N read while one original owns Cmd+Enter): it says
 * "keep-open", so its click clears the marker an earlier submit left and never closes the inbox.
 */
export const DIALOG_PRESS_ATTRIBUTE = "data-dialog-press";

/** The attribute a field uses to name, by id, the button its own Cmd+Enter presses. */
export const FIELD_DEFAULT_ATTRIBUTE = "data-dialog-default-button";

/**
 * The value of `data-dialog-default` for a default whose click, by mouse or shortcut, is not a
 * submit that may close the inbox when it leaves nothing in it. Plain `true` is the ordinary
 * default. It is one value of the one attribute, so a default is one decision: a button that became
 * a default after its click was already a plain action says "keep-open" and cannot forget a second marker.
 */
export const DIALOG_DEFAULT_KEEP_OPEN = "keep-open";

/**
 * The same choice for a button a field names (`FIELD_DEFAULT_ATTRIBUTE`), which is not a default
 * itself and so has no `data-dialog-default` to carry it: the field says it.
 */
export const FIELD_KEEPS_INBOX_OPEN_ATTRIBUTE = "data-dialog-default-button-keeps-inbox-open";

/** The button the focused field names for its Cmd+Enter, or null when it names none. */
export function fieldDefaultButton(focused: Element | null): HTMLButtonElement | null {
  const id = focused?.closest(`[${FIELD_DEFAULT_ATTRIBUTE}]`)?.getAttribute(FIELD_DEFAULT_ATTRIBUTE);
  const button = id ? document.getElementById(id) : null;
  return button instanceof HTMLButtonElement ? button : null;
}

/**
 * The button a click on `target` presses, when that button is one Cmd+Enter could press: a dialog
 * default, or a button some field names as its own. Null for any other click. A "keep-open" button
 * is returned like any other (it is pressed, it moves the selection on when its entry settles, and
 * the inbox counts it as a press); `keepsInboxOpen` says whether it may also close the inbox.
 */
export function dialogSubmitButton(target: Element | null): HTMLButtonElement | null {
  const button = target?.closest("button");
  if (!button) return null;
  if (button.matches(DIALOG_DEFAULT_SELECTOR) || button.hasAttribute(DIALOG_PRESS_ATTRIBUTE)) return button;
  if (button.id && document.querySelector(`[${FIELD_DEFAULT_ATTRIBUTE}="${CSS.escape(button.id)}"]`)) return button;
  return null;
}

/**
 * Whether the click on this submit button must not mark its entry as the one submitted, so it never
 * closes the inbox when it leaves nothing in it: a "keep-open" default, or a button whose field says
 * so. The press is still counted and the selection still advances, as for any submit.
 */
export function keepsInboxOpen(button: HTMLButtonElement): boolean {
  if (button.getAttribute(DIALOG_PRESS_ATTRIBUTE) === DIALOG_DEFAULT_KEEP_OPEN) return true;
  if (button.matches(DIALOG_DEFAULT_SELECTOR)) return button.getAttribute("data-dialog-default") === DIALOG_DEFAULT_KEEP_OPEN;
  const field = button.id ? document.querySelector(`[${FIELD_DEFAULT_ATTRIBUTE}="${CSS.escape(button.id)}"]`) : null;
  return field?.hasAttribute(FIELD_KEEPS_INBOX_OPEN_ATTRIBUTE) ?? false;
}
