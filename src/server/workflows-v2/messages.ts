import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { awaitsOperator, settledIdle } from "@shared/session.ts";
import type { Session } from "@shared/types.ts";
import type { Finding } from "@shared/workflow-v2/details.ts";
import { askedAfterEnd, v2RunIsOpen, type V2MessageKind, type V2ResultOutcome, type V2Wait } from "@shared/workflow-v2/lists.ts";
import { liveDeliveryLaunchBlock } from "@shared/workflow.ts";
import type { injectPrompt } from "../actions.ts";
import { workflowV2Ledger } from "../delivery-ledgers.ts";
import { sessionMessages } from "../harness/index.ts";
import { confirmReservedInjection, injectionFingerprint, releaseInjection, reserveInjection } from "../injections.ts";
import { noteKeyFor, type Registry } from "../registry.ts";
import { transferForNote } from "../session-transfers/store.ts";
import { tailOf } from "./command-rows.ts";
import { REPEATED } from "./instructions.ts";
import { getWorkflowPolicy } from "./library.ts";
import type { BindingRow, MessageRow, V2Store } from "./store.ts";
import { V2_TIMES, backoff } from "./times.ts";

// Everything V2 types into a session. A message is a row before it is typed: `waiting` until the
// session can take it, `sending` from just before the first key, and then `sent` or `unsure`. An
// unsure one is sent once more when nothing shows that it arrived.

export type Inject = typeof injectPrompt;

/** A reminder is only a courtesy. After this many refusals the work is submitted without it. */
const REMINDER_TRIES = 3;

export interface MessagesDeps {
  store: V2Store;
  registry: Registry;
  inject: Inject;
  now?: () => number;
  /** A message's state changed, so its run looks different. */
  changed(bindingId: string): void;
}

export interface NewMessage {
  binding: BindingRow;
  runId: string | null;
  round: number | null;
  nodeId?: string | null;
  kind: V2MessageKind;
  text: string;
}

export class V2Messages {
  private readonly typing = new Map<string, Promise<void>>();
  private readonly now: () => number;
  private stopped = false;

  constructor(private readonly deps: MessagesDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** Store a message. `pump` types it once the session can take it. */
  add(message: NewMessage): MessageRow {
    const at = this.now();
    return this.deps.store.messages.insert({
      id: randomUUID(),
      bindingId: message.binding.id,
      runId: message.runId,
      round: message.round,
      nodeId: message.nodeId ?? null,
      kind: message.kind,
      text: message.text,
      sessionId: null,
      state: deliveryBlocked(message.binding, this.sessionOf(message.binding)) ? "preview" : "waiting",
      fingerprint: injectionFingerprint(message.text),
      tries: 0,
      nextAt: null,
      anchor: null,
      createdAt: at,
      updatedAt: at,
      sentAt: null,
    });
  }

  /** The session asked before its findings were typed. It gets them as the answer, and only there. */
  take(binding: BindingRow): MessageRow | null {
    const waiting = this.deps.store.messages.first(
      "binding_id = ? AND kind = 'findings' AND state = 'waiting' ORDER BY created_at DESC, rowid DESC", binding.id,
    );
    if (!waiting) return null;
    this.update(waiting, { state: "sent", sessionId: binding.sessionId, sentAt: this.now() });
    return waiting;
  }

  /** Forget what a run still had to say. */
  drop(runId: string): void {
    this.deps.store.messages.remove("run_id = ? AND state = 'waiting'", runId);
  }

  /** Forget what was still to be said to this session before its first round. */
  dropEarly(bindingId: string): void {
    this.deps.store.messages.remove("binding_id = ? AND run_id IS NULL AND state = 'waiting'", bindingId);
  }

  /** The session goes on by itself, so nobody has to tell it to. */
  dropContinue(bindingId: string): void {
    this.deps.store.messages.remove("binding_id = ? AND kind = 'continue' AND state = 'waiting'", bindingId);
  }

  /** What V2 is still trying to say to this session, or null. */
  open(binding: BindingRow): MessageRow | null {
    const { messages } = this.deps.store;
    const waiting = messages.first("binding_id = ? AND state IN ('waiting', 'sending') ORDER BY created_at, rowid", binding.id);
    if (waiting) return waiting;
    const newest = messages.first("binding_id = ? ORDER BY created_at DESC, rowid DESC", binding.id);
    return newest?.state === "unsure" && this.wanted(newest) ? newest : null;
  }

  /** Whether a step's words have reached the session. */
  sentFor(row: { runId: string; round: number; nodeId: string }): boolean {
    return this.deps.store.messages.first("run_id = ? AND round = ? AND node_id = ? AND sent_at IS NOT NULL", row.runId, row.round, row.nodeId) !== null;
  }

  /** The newest message this session was sent, or null. */
  lastSent(bindingId: string): MessageRow | null {
    return this.deps.store.messages.first("binding_id = ? AND sent_at IS NOT NULL ORDER BY sent_at DESC, rowid DESC", bindingId);
  }

  /** A restart in the middle of a write: the message may or may not have arrived. */
  recover(): void {
    for (const message of this.deps.store.messages.all("state = 'sending'")) {
      // The anchor is written just before the first key. Without one, nothing was typed.
      if (!message.anchor) {
        this.update(message, { state: "waiting", sessionId: null });
        continue;
      }
      this.update(message, { state: "unsure" });
      this.deps.store.event(message.bindingId, message.runId, "message_unsure",
        "Mission Control restarted while it was sending a message, so it may not have arrived.", this.now());
    }
  }

  /** Try every message whose session can take it now. One per session at a time. */
  pump(): void {
    if (this.stopped) return;
    this.settleUnsure();
    const asked = new Set<string>();
    for (const message of this.deps.store.messages.all("state = 'waiting' ORDER BY created_at, rowid")) {
      if (asked.has(message.bindingId) || this.typing.has(message.bindingId)) continue;
      asked.add(message.bindingId);
      if ((message.nextAt ?? 0) > this.now()) continue;
      const binding = this.deps.store.bindings.get(message.bindingId);
      const session = binding ? this.sessionOf(binding) : null;
      if (!binding) continue;
      if (!this.wanted(message)) {
        this.deps.store.messages.remove("id = ?", message.id);
        continue;
      }
      // It may have waited a while. What you switched off since then counts, not how it was then.
      if (deliveryBlocked(binding, session)) {
        this.onlyShow(message);
        continue;
      }
      if (this.held(session) || !session) continue;
      const done = this.type(message, binding, session)
        .catch((error: unknown) => console.error("workflows v2: a message could not be typed", error))
        .finally(() => {
          this.typing.delete(message.bindingId);
          this.deps.changed(message.bindingId);
        });
      this.typing.set(message.bindingId, done);
    }
  }

  /** You read findings on the run page. A reminder or a "go on" has no reader there. */
  private onlyShow(message: MessageRow): void {
    if (message.kind === "findings" || message.kind === "step") this.update(message, { state: "preview" });
    else this.deps.store.messages.remove("id = ?", message.id);
    if (message.kind === "reminder") this.deps.store.bindings.update(message.bindingId, { remindedAt: null });
    this.deps.changed(message.bindingId);
  }

  /** Whether the session still has a use for this message. */
  private wanted(message: MessageRow): boolean {
    const { store } = this.deps;
    if (message.kind === "continue" && store.bindings.get(message.bindingId)?.turnFailure == null) return false;
    if (!message.runId) return store.latestRunOf(message.bindingId) === null;
    const run = store.runs.get(message.runId);
    if (run === null || run.round !== message.round) return false;
    if (message.nodeId === null) return run.state === "working" || run.state === "step";
    // A step's message counts while the step is open, and once more when you ask for it afterwards.
    if (askedAfterEnd(run, message)) return store.latestRunOf(message.bindingId)?.id === run.id;
    const row = store.resultOf(run.id, run.round, message.nodeId);
    return v2RunIsOpen(run.state) && row !== null && row.state !== "done";
  }

  /**
   * Messages that may not have arrived. Anything the session did since then means it did. If the
   * session has been idle and its transcript is as long as it was, a second copy is sent.
   */
  private settleUnsure(): void {
    const { store } = this.deps;
    const newest = store.messages.all(
      `state = 'unsure' AND binding_id IN (SELECT id FROM workflow2_bindings WHERE state = 'active')
        AND rowid = (SELECT MAX(later.rowid) FROM workflow2_messages later WHERE later.binding_id = workflow2_messages.binding_id)`,
    );
    for (const message of newest) {
      const binding = store.bindings.get(message.bindingId);
      if (!binding || this.typing.has(binding.id) || !this.wanted(message)) continue;
      const session = this.sessionOf(binding);
      if (deliveryBlocked(binding, session)) {
        this.onlyShow(message);
        continue;
      }
      if (!session) continue;
      const typedAt = message.anchor?.deliveredAt ?? message.updatedAt;
      // Another session's work says nothing about a message this one was sent.
      const active = session.id === message.sessionId && (session.lastActivity ?? 0) > typedAt;
      if (active || grew(message)) {
        this.update(message, { state: "sent", sentAt: typedAt });
        store.event(binding.id, message.runId, "message_arrived", "The session went on after the message, so it has arrived.", this.now());
        this.deps.changed(binding.id);
        continue;
      }
      if (this.held(session)) continue;
      const at = this.now();
      store.messages.insert({
        ...message, id: randomUUID(), sessionId: null, state: "waiting", anchor: null, createdAt: at, updatedAt: at,
        ...repeated(message.text),
        // The first repeat goes at once. If that one gets lost too, the gaps grow.
        nextAt: message.tries > 1 ? at + this.gap(message.tries - 1) : null,
      });
      store.event(binding.id, message.runId, "message_repeated", "Nothing shows that the message arrived, so it is sent again.", at);
      this.deps.changed(binding.id);
    }
  }

  private gap(tries: number): number {
    return backoff(tries, V2_TIMES.messageRetry(), V2_TIMES.messageRetryMax());
  }

  /** Why nothing is typed into this session right now, or null when it can take a message. */
  held(session: Session | null): V2Wait | null {
    if (!session || session.state === "exited" || session.state === "stopping" || transferForNote(noteKeyFor(session))) return "no_session";
    if (session.pause) return "session_paused";
    if (this.asksYou(session)) return "session_question";
    return settledIdle(session, this.now(), V2_TIMES.settle()) ? null : "message";
  }

  /** Something is open between you and this session, snoozed or not. A run's own card isn't. */
  asksYou(session: Session): boolean {
    return awaitsOperator(session) || this.deps.registry.completionHeldByQuestion(session);
  }

  typingInto(bindingId: string): boolean {
    return this.typing.has(bindingId);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.settled();
  }

  async settled(): Promise<void> {
    await Promise.all(this.typing.values());
  }

  private sessionOf(binding: BindingRow): Session | null {
    const session = binding.sessionId ? this.deps.registry.getSession(binding.sessionId) : undefined;
    return session && noteKeyFor(session) === binding.noteKey ? session : null;
  }

  private runIsOver(message: MessageRow): boolean {
    const run = message.runId ? this.deps.store.runs.get(message.runId) : null;
    return run !== null && !v2RunIsOpen(run.state) && !askedAfterEnd(run, message);
  }

  private update(message: MessageRow, patch: Partial<MessageRow>): void {
    this.deps.store.messages.update(message.id, { ...patch, updatedAt: this.now() });
  }

  private async type(message: MessageRow, binding: BindingRow, session: Session): Promise<void> {
    const { store, registry } = this.deps;
    this.update(message, { state: "sending", sessionId: session.id, tries: message.tries + 1, nextAt: null });
    let reserved = false;
    const guard: Parameters<Inject>[3] = (phase, receipt) => {
      const live = registry.getSession(session.id);
      if (!live || noteKeyFor(live) !== binding.noteKey) return "the session moved on before the message was typed";
      if (this.runIsOver(message)) return "the run ended before the message was typed";
      const current = store.bindings.get(binding.id);
      if (!current || deliveryBlocked(current, live)) return "live delivery was switched off before the message was typed";
      if (phase === "preflight" || reserved) return null;
      try {
        // At the last moment before the write, so text already in the conversation is never taken for ours.
        const transcript = sessionMessages(live);
        workflowV2Ledger.reserve({ key: binding.noteKey, transcript }, message.text, (row) => ({
          ...row, transcriptPath: transcript?.path ?? null, messageId: receipt ? row.id : null,
        }), this.now(), message.id);
        if (receipt) receipt.clientMessageId = message.id;
        reserveInjection(session.id, message.text, "workflow");
        reserved = true;
        return null;
      } catch (error) {
        return error instanceof Error ? error.message : "the message could not be recorded as Mission Control's";
      }
    };
    let result: Awaited<ReturnType<Inject>>;
    try {
      result = await this.deps.inject(session, message.text, undefined, guard);
    } catch (error) {
      result = { ok: false, pasted: true, submitVerified: false, error: error instanceof Error ? error.message : String(error) };
    }
    if (result.ok) {
      this.update(message, { state: "sent", sentAt: this.now() });
      if (reserved) confirmReservedInjection(session.id, message.text, "workflow");
      return;
    }
    if (result.pasted === false) {
      // Nothing was typed. It is tried again, unless the run it belongs to is over.
      if (reserved) releaseInjection(session.id, message.text);
      workflowV2Ledger.release(binding.noteKey, message.id);
      const tries = message.tries + 1;
      this.update(message, { state: "waiting", sessionId: null, nextAt: this.now() + this.gap(tries) });
      if (this.runIsOver(message)) this.drop(message.runId!);
      else if (message.kind === "reminder" && tries >= REMINDER_TRIES) {
        store.messages.remove("id = ?", message.id);
        store.event(message.bindingId, message.runId, "reminder_skipped",
          `The session couldn't be reminded: ${result.error ?? "it didn't take the message"}.`, this.now());
      }
      return;
    }
    this.update(message, { state: "unsure" });
    store.event(message.bindingId, message.runId, "message_unsure",
      `A message may not have arrived: ${result.error ?? "the terminal didn't answer"}.`, this.now());
  }
}

/** Whether the session's transcript is longer than when this was typed. */
function grew(message: MessageRow): boolean {
  const { transcriptPath = null, transcriptOffset = null } = message.anchor ?? {};
  if (transcriptPath === null || transcriptOffset === null) return false;
  try {
    return statSync(transcriptPath).size > transcriptOffset;
  } catch {
    return false;
  }
}

function repeated(text: string): Pick<MessageRow, "text" | "fingerprint"> {
  const again = text.endsWith(REPEATED) ? text : `${text}\n\n${REPEATED}`;
  return { text: again, fingerprint: injectionFingerprint(again) };
}

/**
 * Whether this binding only shows its messages: preview delivery, or live delivery switched off here.
 * Asked when a message is stored, each time it is tried, and once more just before it is typed.
 * Which repository it is comes from the session, so while that is gone the message waits.
 */
export function deliveryBlocked(binding: BindingRow, session: Session | null): boolean {
  return binding.deliveryMode === "preview"
    || (session !== null && liveDeliveryLaunchBlock(getWorkflowPolicy(), session.cwd, session.repoRoot) !== null);
}

/** What a finished stage has to say about one member. */
export interface StageLine {
  name: string;
  outcome: V2ResultOutcome;
  summary: string | null;
  note: string | null;
  findings: Finding[];
  /** Your critical feedback for it, or null. */
  feedback: string | null;
}

export interface FindingsInput {
  runId: string;
  round: number;
  workflowName: string;
  stage: StageLine[];
  /** What you wrote on the card that sent this. */
  note: string | null;
}

/** Longer than this, and a terminal's paste or the session's attention gives out. */
export const V2_MESSAGE_CHARS = 16_000;
const DETAIL_STEPS = [Number.POSITIVE_INFINITY, 1_500, 600, 200, 0];

/** The findings, shortened only as much as it takes to fit. */
export function findingsMessage(input: FindingsInput): string {
  for (const detail of DETAIL_STEPS) {
    const text = render(input, detail);
    if (text.length <= V2_MESSAGE_CHARS) return text;
  }
  // Hundreds of findings. The titles that fit, and where the rest is.
  const text = render(input, 0);
  return `${text.slice(0, V2_MESSAGE_CHARS - 200).trimEnd()}\n\n(The rest is left out here.) ${fullText(input.runId)}`;
}

/** The same without shortening, for `get_workflow_run`. */
export const fullFindings = (input: FindingsInput): string => render(input, Number.POSITIVE_INFINITY);

const fullText = (runId: string): string => `For the full text, call get_workflow_run with run id ${runId}.`;

function render(input: FindingsInput, detail: number): string {
  const failed = input.stage.filter((line) => line.outcome === "failed");
  const others = input.stage.filter((line) => line.outcome !== "failed");
  let shortened = false;
  const cut = (text: string): string => {
    if (text.length <= detail) return text;
    shortened = true;
    return detail === 0 ? "" : `${text.slice(0, detail).trimEnd()}...`;
  };
  /** The end of an output is where it says what went wrong. */
  const end = (text: string): string => {
    if (text.length <= detail) return text;
    shortened = true;
    return detail === 0 ? "" : `...${tailOf(text, detail)}`;
  };
  const indented = (text: string): string => `\n   ${text.replaceAll("\n", "\n   ")}`;
  // The first line names the run and the round, so this text is recognised as ours for good.
  const parts = [
    `[Mission Control review ${input.runId}, round ${input.round}]`,
    `${input.workflowName} looked at your work and wants changes from ${failed.map((line) => line.name).join(", ")}.`,
  ];
  if (input.note) parts.push(`From the operator:\n${input.note}`);
  for (const line of failed) {
    const findings = line.findings.map((finding, index) => {
      const place = finding.path ? ` (${finding.path}${finding.line ? `:${finding.line}` : ""})` : "";
      const text = finding.detail === finding.title ? "" : cut(finding.detail);
      const output = finding.output ? end(finding.output) : "";
      return `${index + 1}. ${finding.title}${place}${text ? indented(text) : ""}${output ? `\n   It printed:${indented(output)}` : ""}`;
    });
    const said = [line.findings[0]?.detail, `${line.findings.map((finding) => finding.title).join(". ")}.`];
    const summary = line.summary && !said.includes(line.summary) ? cut(line.summary) : "";
    const feedback = line.feedback ? `The operator told this judge: ${line.feedback}` : "";
    parts.push([`## ${line.name}`, summary, ...findings, feedback].filter(Boolean).join("\n"));
  }
  if (others.length > 0) {
    parts.push(others.map((line) => `${line.name}: ${line.outcome === "passed" ? "passed" : `skipped${line.note ? `. ${line.note}` : ""}`}`).join("\n"));
  }
  if (shortened) parts.push(`This was shortened to fit. ${fullText(input.runId)}`);
  parts.push("Make the changes, check them, and then call submit_work with a summary of what you did and evidence that shows it. If you disagree with a finding, say why in the summary. Judges read it.");
  return parts.join("\n\n");
}
