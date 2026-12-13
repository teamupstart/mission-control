import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import {
  COPILOT_MEMORY_PRIVACY_NOTE,
  COPILOT_TIP_RULE_IDS,
  type CopilotLearnerView,
  type CopilotPendingTip,
} from "@shared/copilot.ts";
import { Tooltip } from "../components/Tooltip.tsx";
import { WorkflowConfirmModal } from "../workflows/WorkflowConfirmModal.tsx";
import { copilotTipAction, fetchCopilotLearner, forgetCopilotMemory, resetCopilotMemory } from "../residents/api.ts";
import { copilotSessionNow, dispatchCopilotSession } from "./store.ts";

/**
 * Copilot's memory in the console (Phase 4, `docs/copilot.md#memory`): the learner view the header
 * chip and menu read, the tip card, and What Copilot knows about you.
 */

/**
 * The learner view, read on mount and again whenever `key` changes. It also feeds the pending tip
 * to the store. The third value is why the last read failed, or null.
 */
export function useCopilotLearner(key: unknown): [CopilotLearnerView | null, () => void, string | null] {
  const [view, setView] = useState<CopilotLearnerView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    let live = true;
    const tipVersion = copilotSessionNow().tipVersion;
    fetchCopilotLearner()
      .then((next) => {
        if (!live) return;
        setView(next);
        setError(null);
        // A `copilot_tip` that arrived while this read was in flight is newer than its answer.
        if (copilotSessionNow().tipVersion === tipVersion) dispatchCopilotSession({ type: "tip", tip: next.pendingTip });
      })
      .catch((cause: unknown) => {
        if (live) setError(cause instanceof Error ? cause.message : "Copilot's memory could not be read.");
      });
    return () => { live = false; };
  }, [key, nonce]);
  return [view, useCallback(() => setNonce((value) => value + 1), []), error];
}

/**
 * Each tip's question on its way to Copilot or already with it, by rule and raise time. Kept
 * outside the card, so closing the console does not forget it: a second Show me while one is
 * sending does nothing, and one after delivery only acknowledges, never sending the question twice.
 */
const tipDelivery = new Map<string, "sending" | "delivered">();

/** The tip card, pinned at the top of the console while a tip waits. */
export function CopilotTipCard({ tip, canAsk, onAsk }: {
  tip: CopilotPendingTip;
  /** Whether Copilot's conversation can take a message now. */
  canAsk: boolean;
  /** Send the tip's question to Copilot; resolves true once it has it. */
  onAsk: (question: string) => Promise<boolean> | void;
}): React.JSX.Element {
  const [error, setError] = useState<string | null>(null);
  const identity = `${tip.ruleId}:${tip.raisedAt}`;
  const act = (action: "show" | "hide" | "dismiss") => {
    setError(null);
    copilotTipAction(tip.ruleId, action).catch((cause: unknown) => setError(cause instanceof Error ? cause.message : "Copilot did not take that."));
  };
  return (
    <section className="copilot-tip" aria-label="Copilot tip">
      <p className="copilot-tip-text">{tip.text}</p>
      <div className="copilot-tip-actions">
        <Tooltip label={`Ask Copilot: ${tip.question}`}>
          <button
            type="button"
            className="btn"
            disabled={!canAsk}
            onClick={() => {
              const delivery = tipDelivery.get(identity);
              if (delivery === "sending") return;
              if (delivery === "delivered") { act("show"); return; }
              tipDelivery.set(identity, "sending");
              void Promise.resolve(onAsk(tip.question)).then((sent) => {
                if (sent === false) { tipDelivery.delete(identity); return; }
                tipDelivery.set(identity, "delivered");
                act("show");
              }, () => { tipDelivery.delete(identity); });
            }}
          >
            Show me
          </button>
        </Tooltip>
        <Tooltip label="Hide this tip until the next one">
          <button type="button" className="btn btn-ghost" onClick={() => act("hide")}>Not now</button>
        </Tooltip>
        <Tooltip label="Never suggest this again">
          <button type="button" className="btn btn-ghost" onClick={() => act("dismiss")}>Don't suggest this</button>
        </Tooltip>
      </div>
      {error && <p className="copilot-memory-error" role="alert">{error}</p>}
    </section>
  );
}

const LESSON_STATE: Record<string, string> = { taught: "Taught, not yet used", learned: "Learned", dismissed: "Not wanted" };
const TIP_STATE: Record<string, string> = { pending: "Waiting", shown: "Seen", learned: "Learned", dismissed: "Not wanted" };

function tipLabel(ruleId: string): string {
  return (COPILOT_TIP_RULE_IDS as readonly string[]).includes(ruleId) ? ruleId.replace(/-/g, " ") : ruleId;
}

/** What Copilot knows about you: the learner record in plain words, with Forget on each row and Reset. */
export function CopilotMemoryView({ view, loadError = null, onChanged, onBack }: {
  view: CopilotLearnerView | null;
  /** Why the last read failed, shown with Try again while there is nothing to list. */
  loadError?: string | null;
  onChanged: () => void;
  onBack: () => void;
}): React.JSX.Element {
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const forget = (kind: "lesson" | "tip" | "preference" | "connector", id: string) => {
    setError(null);
    forgetCopilotMemory(kind, id).then(onChanged, (cause: unknown) => setError(cause instanceof Error ? cause.message : "Not forgotten."));
  };
  const reset = () => {
    setConfirming(false);
    setBusy(true);
    setError(null);
    resetCopilotMemory()
      .then(() => setNotice("Copilot's memory is cleared, and Copilot is starting again."))
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : "Copilot's memory was not reset."))
      .finally(() => { setBusy(false); onChanged(); });
  };
  const learner = view?.learner;
  const preferences = Object.entries(learner?.preferences ?? {});
  return (
    <section className="copilot-memory" aria-labelledby="copilot-memory-title">
      <div className="copilot-memory-head">
        <h3 id="copilot-memory-title">What Copilot knows about you</h3>
        <Tooltip label="Back to your conversation with Copilot">
          <button type="button" className="btn btn-ghost" onClick={onBack}>Back to the conversation</button>
        </Tooltip>
      </div>
      <p className="copilot-privacy">{COPILOT_MEMORY_PRIVACY_NOTE}</p>
      {view?.status === "repair" && (
        <div className="copilot-memory-repair" role="alert">
          <p className="copilot-state-title">Memory needs repair</p>
          <p>Copilot's learner record could not be read, so Copilot treats it as empty. Reset clears it.</p>
        </div>
      )}
      {loadError !== null && (
        <div className="copilot-memory-repair" role="alert">
          <p className="copilot-state-title">{view === null ? "Copilot's memory could not be read" : "Copilot's memory could not be refreshed"}</p>
          <p>{loadError}</p>
          <Tooltip label="Read Copilot's memory again">
            <button type="button" className="btn btn-ghost" onClick={onChanged}>Try again</button>
          </Tooltip>
        </div>
      )}
      {view === null ? (loadError === null && <p role="status">Loading…</p>) : (
        <>
          <MemoryGroup title="Lessons" empty="Copilot hasn't taught you anything yet.">
            {learner!.lessons.map((lesson) => (
              <MemoryRow key={lesson.id} label={lesson.topic} detail={LESSON_STATE[lesson.state] ?? lesson.state} onForget={() => forget("lesson", lesson.id)} />
            ))}
          </MemoryGroup>
          <MemoryGroup title="Tips" empty="No tips yet.">
            {learner!.tips.map((tip) => (
              <MemoryRow key={tip.ruleId} label={tipLabel(tip.ruleId)} detail={TIP_STATE[tip.state] ?? tip.state} onForget={() => forget("tip", tip.ruleId)} />
            ))}
          </MemoryGroup>
          <MemoryGroup title="Preferences" empty="You haven't told Copilot any preferences.">
            {preferences.map(([key, value]) => (
              <MemoryRow key={key} label={key.replace(/-/g, " ")} detail={value} onForget={() => forget("preference", key)} />
            ))}
          </MemoryGroup>
          {/* Forgetting a grant makes Copilot ask in the inbox again before it next uses that connector. */}
          <MemoryGroup title="Connectors you allowed" empty="Copilot hasn't asked to use a connector.">
            {(learner!.connectorGrants ?? []).map((grant) => (
              <MemoryRow
                key={grant.connector}
                label={grant.connector}
                detail={grant.scope ? `Allowed: ${grant.scope}` : "Allowed"}
                onForget={() => forget("connector", grant.connector)}
              />
            ))}
          </MemoryGroup>
        </>
      )}
      <div className="copilot-memory-foot">
        <Tooltip label="End Copilot's conversation, clear everything it remembers and start it again">
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => setConfirming(true)}>Reset Copilot's memory</button>
        </Tooltip>
      </div>
      {error && <p className="copilot-memory-error" role="alert">{error}</p>}
      {notice && <p className="copilot-memory-notice" role="status">{notice}</p>}
      {confirming && createPortal(<WorkflowConfirmModal onClose={() => setConfirming(false)} request={{
        title: "Reset Copilot's memory",
        body: "This completes Copilot's current conversation, permanently clears its memory folder (this list, its notes and its auto-memory), and starts Copilot again with nothing remembered. Its settings are kept.",
        confirmLabel: "Reset memory",
        confirmHint: "Clear everything Copilot remembers and restart it",
        danger: true,
        onConfirm: reset,
      }} />, document.body)}
    </section>
  );
}

function MemoryGroup({ title, empty, children }: { title: string; empty: string; children: React.ReactNode[] }): React.JSX.Element {
  return (
    <div className="copilot-memory-group">
      <h4>{title}</h4>
      {children.length === 0 ? <p className="copilot-memory-empty">{empty}</p> : <ul aria-label={title}>{children}</ul>}
    </div>
  );
}

function MemoryRow({ label, detail, onForget }: { label: string; detail: string; onForget: () => void }): React.JSX.Element {
  return (
    <li className="copilot-memory-row">
      <span className="copilot-memory-label">{label}</span>
      <span className="copilot-memory-detail">{detail}</span>
      <Tooltip label={`Make Copilot forget "${label}"`}>
        <button type="button" className="btn btn-ghost btn-sm" aria-label={`Forget ${label}`} onClick={onForget}>Forget</button>
      </Tooltip>
    </li>
  );
}
