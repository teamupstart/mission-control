import { useContext } from "react";
import { WakeWordHintContext } from "../lib/agent-names.ts";
import { hintExample } from "./AgentName.tsx";
import type { HintName } from "@shared/inbox.ts";
import { optionLetter, spokenOrdinal } from "@shared/voice-answers.ts";
import type { PlanDecision, PlanDecisionOption } from "@shared/types.ts";
import { type DashboardVoiceAnswer, voiceCardDeadline, voiceCountdownSeconds } from "../lib/voice-card-clock.ts";
import { useNow } from "../useNow.ts";
import { Tooltip } from "./Tooltip.tsx";
import { VoiceIcon } from "./VoiceCardView.tsx";

/** Keep examples below the actions so choices come first and commands need no extra click. */
export function CardVoiceFoot({ children }: { children: React.ReactNode }) {
  return <div className="vh-foot"><VoiceIcon name="mic" /><span>{children}</span></div>;
}

/** A call sign starts a message in unnamed mode. */
function spokenExample(address: HintName, command: string, unnamed: boolean, wakeWord: string | undefined) {
  return unnamed ? hintExample("", command) : hintExample(address, "{name}, " + command, wakeWord);
}

function CallSignNote({ wakeWord }: { wakeWord: string | undefined }) {
  return wakeWord === undefined ? <> A call sign starts a message.</> : <> <q>{wakeWord}</q> and a call sign start a message.</>;
}

/** Badge lists have no choice verb. A radio (or a single checkbox) can only take one letter. */
function supportsMultiple(decision: PlanDecision) {
  return decision.multiSelect && decision.options.length > 1;
}

function checkboxExample(decision: PlanDecision) {
  const last = Math.min(2, decision.options.length - 1);
  const labels = decision.options[0]!.label + " and " + decision.options[last]!.label;
  return {
    letters: "A " + optionLetter(last),
    choices: labels.length <= 40 ? labels : "options A and " + optionLetter(last),
  };
}

export function QuestionVoiceHint({ name, decision, mode, directAnswers = false }: {
  name?: HintName; decision?: PlanDecision; mode: "named" | "unnamed" | "practice"; directAnswers?: boolean;
}) {
  const wakeWord = useContext(WakeWordHintContext);
  const unnamed = mode !== "named";
  const address = name ?? "reply";
  const prefix = unnamed || name ? "Say " : "No spoken name. With this card open, say ";
  const say = (command: string) => spokenExample(address, command, unnamed, wakeWord);
  if (!decision) {
    // Free-text questions have no option matcher or letter badges.
    if (unnamed) return <CardVoiceFoot>Say your answer in your own words.<CallSignNote wakeWord={wakeWord} /></CardVoiceFoot>;
    return <CardVoiceFoot>{prefix}{say(name ? "my answer is …" : "…")} to answer in your own words.</CardVoiceFoot>;
  }
  if (!decision.options.length) return null;
  // Dictating into the focused field bypasses option matching.
  const other = decision.allowOther && (directAnswers
    ? " Focus the answer field to dictate your answer."
    : " Focus the Other field to dictate your answer.");
  if (mode === "practice" && decision.options.length > 1) return <CardVoiceFoot>Say {say("option B")}.{other}</CardVoiceFoot>;
  const multi = supportsMultiple(decision) && checkboxExample(decision);
  // A named list needs the explicit answer opener to reach the question instead of the agent.
  const choice = multi
    ? <>{say(name && !unnamed ? "my answer is " + multi.letters : multi.letters)} to choose {multi.choices}</>
    : <>{say("pick A")} or {say("select A")}</>;
  return <CardVoiceFoot>{prefix}{choice}.{unnamed && <CallSignNote wakeWord={wakeWord} />}{other}</CardVoiceFoot>;
}

export function PlanVoiceHint({ address, decisions, answered, missing, refused, unnamed = false }: {
  address: HintName; decisions: PlanDecision[]; answered: number; missing: number; refused: boolean; unnamed?: boolean;
}) {
  const wakeWord = useContext(WakeWordHintContext);
  const say = (command: string) => spokenExample(address, command, unnamed, wakeWord);
  const submit = say("submit");
  const phrase = (index: number, letters: string) => spokenOrdinal(index + 1) + " " + letters;
  if (!decisions.length || decisions.some(d => !d.options.length)) return null;
  if (missing < 0) {
    return <CardVoiceFoot>All {answered === 3 ? "three" : answered} answered. Say {submit}, or click Submit.</CardVoiceFoot>;
  }
  if (refused || answered > 0) {
    const next = decisions[missing]!;
    const multi = supportsMultiple(next) && checkboxExample(next);
    return <CardVoiceFoot>{refused ? "Answer the missing decision. " : "Draft only. "}
      Say {say(phrase(missing, "A"))}{multi && <> or {say(phrase(missing, multi.letters))}</>}.
      {answered === decisions.length - 1 && <> Then say {submit}.</>}
    </CardVoiceFoot>;
  }
  // Use the visible ordinals and cap each sample letter at the last badge on that row.
  const sample = [0, 2, 1]; // first A, second C, third B
  const example = decisions.slice(0, sample.length).map((d, i) =>
    phrase(i, optionLetter(Math.min(sample[i]!, d.options.length - 1)))).join(", ");
  const index = decisions.findIndex(supportsMultiple);
  const multi = index >= 0 && checkboxExample(decisions[index]!);
  return <CardVoiceFoot>
    Say {say(example)}.
    {multi && <><br />For {multi.choices}, say {say(phrase(index, multi.letters))}.</>}
    {unnamed && <CallSignNote wakeWord={wakeWord} />}
  </CardVoiceFoot>;
}

const monotonicNow = () => performance.now();

export function VoiceAnswerFooter({ answer, options, act, cancelStatus, canSubmit }: {
  answer: DashboardVoiceAnswer; canSubmit: boolean; options?: PlanDecisionOption[]; cancelStatus?: "requested" | "failed"; act(action: "cancel" | "send-now"): Promise<void>;
}) {
  const now = useNow(true, 100, monotonicNow);
  const remaining = Math.min(answer.windowMs, Math.max(0, voiceCardDeadline(answer)! - now));
  const submitHint = cancelStatus ? "Cancellation is awaiting confirmation"
    : !canSubmit ? "Focus this question in this dashboard to submit here" : "Submit this voice answer before the countdown ends (Cmd+Enter)";
  const selected = answer.selections?.[0]?.selected[0];
  const alternate = selected ? options?.findIndex(option => option.id !== selected) : -1;
  return <div className="av-foot" role="status">
    <div className="vc-count"><i style={{ width: (answer.windowMs ? remaining / answer.windowMs * 100 : 0) + "%" }} /></div>
    <div className="av-foot-row"><VoiceIcon name="mic" /><span className="av-grow">{cancelStatus ? "Pending voice answer: " : answer.switched ? "Changed to " : "Voice answer: "}
      <b>{cancelStatus && !selected ? answer.text : answer.label}</b><span className="av-foot-sub">
        {remaining === 0 ? "waiting for confirmation" : <>submits in <b>{answer.provisionalDeadline ? "≤" : ""}{voiceCountdownSeconds(remaining, answer.windowMs)}s</b></>}
      </span></span>
      <Tooltip label={cancelStatus ? "Request cancellation again" : "Cancel this pending voice answer"}>
        <button className="btn btn-ghost" onClick={() => void act("cancel")}>{cancelStatus ? "Retry cancel" : "Cancel"}</button>
      </Tooltip>
      <Tooltip label={submitHint}>
        <button className="btn btn-approve" data-dialog-default="keep-open" disabled={!canSubmit || !!cancelStatus || remaining === 0} onClick={() => void act("send-now")}>Submit now</button>
      </Tooltip></div>
    <span className="av-hint">{cancelStatus
      ? (cancelStatus === "failed" ? "Could not cancel the voice answer." : "Cancellation requested.")
      : <>Say <q>cancel</q> to stop{alternate != null && alternate >= 0 && <>, or <q>no, {optionLetter(alternate)}</q> to switch</>}.</>}</span>
  </div>;
}
