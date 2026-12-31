import type { Session } from "@shared/types.ts";
import { V2_RESULT_LABELS } from "@shared/workflow-v2/label.ts";
import { V2_SUBMIT_LIMITS, type SubmitWorkInput, type SubmitWorkReply } from "@shared/workflow-v2/requests.ts";
import { noteKeyFor } from "../registry.ts";
import { checkoutsOf } from "./checkouts.ts";
import type { V2Engine } from "./engine.ts";
import type { BindingRow, RunRow } from "./store.ts";

// What `submit_work` does in every state (phase 2, step 8). It always succeeds for a bound
// session: evidence that can't be kept is reported, and work that can't be judged yet is kept.

const cut = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max)}\n[cut: the summary was longer]`);
const END_TURN = "End your turn now.";

/** `other` names the tool this session should use, when no V2 workflow is bound to it. */
export async function submitWork(engine: V2Engine, session: Session, input: SubmitWorkInput, other: () => string): Promise<SubmitWorkReply> {
  const { store, deps, messages } = engine;
  const summary = cut(input.summary, V2_SUBMIT_LIMITS.summaryChars);
  const noteKey = noteKeyFor(session);
  const bound = store.activeBindingFor(noteKey);
  if (!bound) return { message: other(), runId: null, round: null, evidence: [] };
  const checkouts = input.evidence?.length && session.cwd
    ? await checkoutsOf(session.cwd, engine.taskOf(bound)).catch(() => [])
    : [];
  const attached = await deps.evidence.attach(bound.id, input.evidence ?? [], checkouts);
  // Nothing waits from here on, so what is read now is still true when it is written.
  const binding = store.bindings.get(bound.id);
  if (!binding || binding.state !== "active") {
    return { message: "The workflow was unbound while you submitted. Nothing will be reviewed.", runId: null, round: null, evidence: attached.reply };
  }
  const run = store.openRunOf(binding.id);
  const reply = (message: string, on: RunRow | null = run): SubmitWorkReply =>
    ({ message, runId: on?.id ?? null, round: on?.round ?? null, evidence: attached.reply });
  const keep = (): void => store.write(() => attached.write(null));

  if (!run) {
    const last = store.latestRunOf(binding.id);
    if (last) {
      keep();
      const ended = last.state === "finished" && last.result ? `finished: ${V2_RESULT_LABELS[last.result]}` : "was stopped";
      return reply(`The review of this session's work ${ended}. Your evidence is kept. The operator can start another review with Review again. ${END_TURN}`, last);
    }
    if (binding.triggerMode === "manual") {
      store.write(() => {
        attached.write(null);
        store.bindings.update(binding.id, { pendingSubmission: { summary, at: engine.now() }, updatedAt: engine.now() });
        store.event(binding.id, null, "submission_kept", "The session submitted its work. It waits for you to start the review.", engine.now());
      });
      engine.publishBinding(binding.id);
      return reply(`Your work is saved. The operator starts this workflow's reviews, so nothing is reviewed until they do. ${END_TURN}`);
    }
    return started(engine, binding, attached, summary, reply);
  }

  switch (run.state) {
    case "working": {
      const waiting = messages.take(binding);
      if (!waiting) return started(engine, binding, attached, summary, reply);
      // It hasn't seen what round it is answering, so this isn't its answer yet.
      keep();
      engine.publish(run.id);
      return {
        ...reply(`The judges had already reviewed round ${run.round}, and their findings hadn't reached you yet. Here they are. Make the changes, then call submit_work again.`),
        findings: waiting.text,
      };
    }
    case "step":
      store.write(() => attached.write({ runId: run.id, round: run.round }));
      engine.stepSubmitted(run);
      return reply(`Your evidence was added to this round, for the judges that come after this step. ${END_TURN}`);
    case "asking":
      keep();
      return reply(`This review is waiting for the operator's decision. Your evidence is kept for the next round. ${END_TURN}`);
    default:
      keep();
      return reply(`Round ${run.round} is still being reviewed. Your evidence is kept for the next round. ${END_TURN} The result comes to you as a message.`);
  }
}

function started(
  engine: V2Engine, binding: BindingRow, attached: { write: (round: null) => void }, summary: string,
  reply: (message: string, on: RunRow | null) => SubmitWorkReply,
): SubmitWorkReply {
  engine.store.write(() => attached.write(null));
  const run = engine.startRound(binding, "session", summary);
  const back = binding.deliveryMode === "preview"
    ? "The operator sees the findings and passes them on to you."
    : "The result comes to you as a message.";
  return reply(`Your work was submitted. Round ${run.round} is being reviewed. ${END_TURN} ${back}`, run);
}
