import { useContext } from "react";
import { inboxAction, spokenHintExample, spokenHintText, type HintName, type InboxActionId } from "@shared/inbox.ts";
import { voiceButtonActions } from "../lib/voice-inbox.ts";
import type { DIALOG_DEFAULT_KEEP_OPEN } from "../lib/dialog-default.ts";
import { quotedReferenceName } from "@shared/voice-names.ts";
import { residentAccentStyle } from "../residents/marker.ts";
import { VoiceHintsContext, WakeWordHintContext, type AgentNameView } from "../lib/agent-names.ts";
import { Tooltip } from "./Tooltip.tsx";
import { CallSignMark } from "./layouts/CallSignMark.tsx";

/** Keep the command's quotation marks around the phrase only when its name is ordinary. */
export function hintExample(name: HintName, template: string, wakeWord?: string) {
  const { phrase, quoteCommand } = spokenHintExample(name, template, wakeWord);
  return quoteCommand ? <q>{phrase}</q> : phrase;
}

/** An agent's name, in its resident's board colour when a resident name won. */
export function AgentName({
  view,
  className,
}: {
  view: AgentNameView;
  className?: string;
}): React.JSX.Element {
  const classes = [className, view.colorId ? "agent-name-resident" : null].filter(Boolean).join(" ");
  return (
    <strong
      className={classes || undefined}
      style={view.colorId ? residentAccentStyle(view.colorId) : undefined}
    >
      {view.name}
    </strong>
  );
}

/**
 * `AgentName`, then the call sign the view carries (`agentNamePairView`) in quotes, drawn by the
 * board card's own `CallSignMark`: its Trailing badge, or the Console rail's compact pill where a
 * row has no room for the badge. Without a call sign it is `AgentName` alone.
 */
export function AgentNameWithCallSign({
  view,
  compact = false,
}: {
  view: AgentNameView;
  compact?: boolean;
}): React.JSX.Element {
  return (
    <>
      <AgentName view={view} />
      {view.callSign && <CallSignMark name={quotedReferenceName(view.callSign)} style={compact ? "rail" : "badge"} />}
    </>
  );
}

/**
 * The spoken form of one card action, in lighter text beside its control. Renders nothing until
 * `VoiceHintsContext` turns hints on, which only the voice plan does.
 */
export function SpokenHint({
  command,
  instruction,
  action,
  name,
  cardOpen = false,
}: {
  action: InboxActionId;
  name: HintName;
  command?: string;
  instruction?: string;
  /** Whether the card is open on screen, which adds the action's short form when it has one. */
  cardOpen?: boolean;
}): React.JSX.Element | null {
  const on = useContext(VoiceHintsContext);
  const wakeWord = useContext(WakeWordHintContext);
  if (!on) return null;
  const text = spokenHintText(inboxAction(action), name, cardOpen, wakeWord);
  return text ? <span className="spoken-hint" data-spoken-action={action}>{command ? <>Say {hintExample(name, command, wakeWord)} {instruction}</> : text}</span> : null;
}

/**
 * A card control drawn from its `INBOX_ACTIONS` entry, with its spoken hint beside it. `label`
 * draws the same action under another word (Retry for a failed follow-up) without making it a
 * second action: its id and spoken form stay the entry's.
 */
export function InboxActionButton({
  action,
  name,
  tooltip,
  onClick, onDictate, dictateDisabled,
  label,
  className = "btn btn-ghost",
  disabled = false,
  cardOpen = false,
  dialogDefault = false,
  dialogPress,
  voiceEnabled = true,
  id,
  ariaLabel,
  ariaExpanded,
  ariaControls,
}: {
  action: InboxActionId;
  /** The agent's display name, for the hint. */
  name: HintName;
  tooltip: string;
  onClick: () => void;
  onDictate?: (text: string) => void;
  dictateDisabled?: boolean;
  label?: string;
  className?: string;
  disabled?: boolean;
  cardOpen?: boolean;
  /**
   * Let the enclosing dialog activate this button with Cmd+Enter or Ctrl+Enter. `"keep-open"` is the
   * same default whose click, by mouse or shortcut, is not a submit that may close the inbox when it
   * leaves nothing in it: the choice for a button that became a default after its click was already
   * a plain action. One value, so a default is one decision (`lib/dialog-default.ts`).
   */
  dialogDefault?: boolean | typeof DIALOG_DEFAULT_KEEP_OPEN;
  /**
   * For a button that is not the default at the moment but whose click is still a press the split
   * inbox counts, and must keep the inbox open (`lib/dialog-default.ts`).
   */
  dialogPress?: typeof DIALOG_DEFAULT_KEEP_OPEN;
  /**
   * Opt a secondary control inside a parent card (such as a paired Reply inside a Report card)
   * out of card-level voice action binding so voice commands always target the parent card.
   */
  voiceEnabled?: boolean;
  /**
   * The button's element id, so a field can name it as the button its own Cmd+Enter presses
   * (`data-dialog-default-button`, `lib/dialog-default.ts`).
   */
  id?: string;
  ariaLabel?: string;
  /** For a control that shows and hides something: whether it is shown now. */
  ariaExpanded?: boolean;
  ariaControls?: string;
}): React.JSX.Element {
  const spec = inboxAction(action);
  const voiceActive = voiceEnabled && spec.spoken !== null;
  return (
    <>
      <Tooltip label={tooltip}>
        <button
          type="button"
          id={id}
          className={className}
          disabled={disabled}
          aria-label={ariaLabel}
          aria-expanded={ariaExpanded}
          aria-controls={ariaControls}
          data-dialog-default={dialogDefault === true ? true : dialogDefault || undefined}
          data-dialog-press={dialogPress}
          data-inbox-action={spec.id}
          data-voice-action={voiceActive && !(onDictate ? dictateDisabled : disabled) ? spec.id : undefined}
          ref={button => {
            if (!button || !voiceActive) return;
            voiceButtonActions.set(button, onDictate ?? onClick);
            return () => { voiceButtonActions.delete(button); };
          }}
          onClick={onClick}
        >
          {label ?? spec.label}
        </button>
      </Tooltip>
      {voiceEnabled && <SpokenHint action={action} name={name} cardOpen={cardOpen} />}
    </>
  );
}
