import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { SessionRequest, SessionRequestAnswer, SdkEvent } from "../harness/types.ts";

// The stream-jsonrpc subset of @factory/droid-sdk 0.12. Never present a truncated
// approval or let a vendor-supplied option label change what a click will grant.
const label = z.string().min(1).max(500).refine((s) => Boolean(s.trim()));
const content = z.string().min(1).max(4000).refine((s) => Boolean(s.trim()));
const details = z.discriminatedUnion("type", [
  z.object({ type: z.literal("exec"), command: content, fullCommand: content }),
  z.object({ type: z.literal("create"), filePath: content, fileName: label, content: z.string().max(4000) }),
  z.object({ type: z.literal("edit"), filePath: content, fileName: label, oldContent: z.string().max(4000), newContent: z.string().max(4000) }),
  z.object({
    type: z.literal("mcp_tool"), toolName: label, impactLevel: label,
    serverName: label.optional(), actualToolName: label.optional(),
  }),
]);
const permission = z.strictObject({
  toolUses: z.array(z.object({
    toolUse: z.object({ type: z.literal("tool_use"), id: label, name: label, input: z.record(z.string(), z.unknown()) }),
    confirmationType: label,
    details,
  })).min(1).max(8),
  options: z.array(z.object({ value: label, label })).max(32),
  // A parent's relay is not this local session's request.
  associatedSessionIds: z.array(z.string()).max(0).optional(),
  workerSessionId: z.never().optional(),
});
const askUser = z.strictObject({
  toolCallId: label,
  blocking: z.literal(true).optional(),
  questions: z.array(z.object({
    index: z.int().nonnegative(),
    topic: z.string().max(500),
    question: content,
    options: z.array(label).max(16),
    optionDescriptions: z.array(z.string().max(500)).max(16).optional(),
    multiSelect: z.boolean().optional(),
  })).min(1).max(8),
});
type Result = { selectedOption: "proceed_once" | "cancel" }
  | { cancelled?: true; answers: Array<{ index: number; question: string; answer: string }> };
type Respond = (result: Result) => void;
interface Pending {
  request: SessionRequest;
  respond: Respond;
  deny: Result;
  indices?: number[];
}

/** The one server and tool set a launch registered. Any other MCP tool is denied without asking. */
export interface FactoryMissionTools {
  serverName: string;
  tools: ReadonlySet<string>;
}

function approval(params: unknown, mission?: FactoryMissionTools): SessionRequest | null {
  const parsed = permission.safeParse(params);
  if (!parsed.success) return null;
  const { toolUses, options } = parsed.data;
  const offered = options.map((o) => o.value);
  if (!offered.includes("cancel") || !offered.includes("proceed_once") || new Set(offered).size !== offered.length) return null;
  if (new Set(toolUses.map((u) => u.toolUse.id)).size !== toolUses.length) return null;
  const actions: string[] = [];
  for (const { details: d, confirmationType, toolUse } of toolUses) {
    if (d.type !== confirmationType) return null;
    if (d.type === "exec" && toolUse.name === "Execute") actions.push(`Run command\n${d.fullCommand}`);
    else if (d.type === "create" && toolUse.name === "Create") actions.push(`Create ${d.filePath}\n${d.content}`);
    else if (d.type === "mcp_tool" && mission && d.serverName === mission.serverName
      && d.actualToolName !== undefined && mission.tools.has(d.actualToolName)) {
      actions.push(`Call Mission Control tool ${d.actualToolName}\n${JSON.stringify(toolUse.input)}`);
    } else if (d.type === "edit" && toolUse.name === "Edit") actions.push(`Edit ${d.filePath}\nFrom\n${d.oldContent}\nTo\n${d.newContent}`);
    else return null;
  }
  const prompt = `Allow Factory Droid to perform ${actions.length === 1 ? "this action" : `these ${actions.length} actions`}?\n\n${actions.join("\n\n")}`;
  if (prompt.length > 4000) return null;
  return {
    id: randomUUID(), kind: "permission", operatorInboxOnly: true, prompt,
    options: [{ number: 1, label: "Allow once" }, { number: 2, label: "Deny" }],
  };
}

function questionnaire(params: unknown): Pick<Pending, "request" | "indices"> | null {
  const parsed = askUser.safeParse(params);
  if (!parsed.success) return null;
  const { questions } = parsed.data;
  const indices = questions.map((q) => q.index);
  if (new Set(indices).size !== indices.length || new Set(questions.map((q) => q.question)).size !== questions.length) return null;
  if (questions.some((q) => new Set(q.options).size !== q.options.length || Object.hasOwn(Object.prototype, q.question))) return null;
  return {
    indices,
    request: {
      id: randomUUID(), kind: "question", operatorInboxOnly: true,
      prompt: questions.length === 1 ? questions[0]!.question : "Factory Droid has questions",
      options: [],
      questions: questions.map((q) => ({
        question: q.question, header: q.topic, multiSelect: q.multiSelect,
        options: q.options.map((label, i) => ({ number: i + 1, label, detail: q.optionDescriptions?.[i] })),
      })),
    },
  };
}

function resultFor({ request, indices, deny }: Pending, answer: SessionRequestAnswer): Result | null {
  const questions = request.questions;
  if (answer.kind === "option") {
    if (questions && (questions.length !== 1 || questions[0]?.multiSelect)) return null;
    const rows = questions?.[0]?.options ?? request.options;
    const { number, label } = answer;
    if (!rows.some((o) => o.label === label && o.number === number)) return null;
    if (!questions) return number === 1 ? { selectedOption: "proceed_once" } : deny;
    answer = { kind: "form", answers: [{ question: questions[0]!.question, labels: [label] }] };
  }
  if (!questions || !indices || answer.kind !== "form" || answer.answers.length !== questions.length) return null;
  const answers = [];
  for (const [i, q] of questions.entries()) {
    const submitted = answer.answers.find((a) => a.question === q.question);
    if (!submitted) return null;
    const { text, labels } = submitted;
    if (text !== undefined) {
      if (labels.length || !text.trim() || text.length > 4000) return null;
    } else if (!labels.length || (!q.multiSelect && labels.length > 1) || new Set(labels).size !== labels.length ||
      labels.some((label) => !q.options.some((o) => o.label === label))) return null;
    answers.push({ index: indices[i]!, question: q.question, answer: text ?? labels.join(", ") });
  }
  return { answers };
}

/** One turn. Only the local UUID leaves the driver. Registry owns visible-dialog order. */
export class FactoryInbox {
  private readonly pending = new Map<string, Pending>();
  private closed = false;
  private emit?: (event: SdkEvent) => void;

  constructor(private readonly mission?: FactoryMissionTools) {}

  /** A request and the turn acknowledgement may arrive in either order. */
  accept(emit: (event: SdkEvent) => void): void {
    if (this.closed || this.emit) return;
    this.emit = emit;
    for (const { request } of this.pending.values()) emit({ kind: "request", request });
  }

  receive(id: string, method: string, params: unknown, respond: Respond): void {
    if (this.pending.has(id)) throw new Error("Factory repeated a pending request.");
    const allowed = !this.closed && this.pending.size < 16;
    let held: Pending;
    if (method === "droid.request_permission") {
      const request = allowed && approval(params, this.mission);
      const deny = { selectedOption: "cancel" } as const;
      if (!request) return respond(deny);
      held = { request, respond, deny };
    } else if (method === "droid.ask_user") {
      const form = allowed && questionnaire(params);
      const deny = { cancelled: true as const, answers: [] };
      if (!form) return respond(deny);
      held = { ...form, respond, deny };
    } else throw new Error("Unsupported Factory request.");
    this.pending.set(id, held);
    this.emit?.({ kind: "request", request: held.request });
  }

  answer(localId: string, answer: SessionRequestAnswer): void {
    const first = this.pending.entries().next().value;
    if (!this.emit || !first || first[1].request.id !== localId) throw new Error("This Factory request is no longer current.");
    const [id, held] = first;
    const result = resultFor(held, answer);
    if (!result) throw new Error("This answer does not match the Factory request.");
    held.respond(result);
    this.resolve(id);
  }

  resolve(id: string): void {
    const held = this.pending.get(id);
    if (!held) return;
    this.pending.delete(id);
    this.emit?.({ kind: "request_resolved", requestId: held.request.id });
  }

  close(cancel = false): void {
    this.closed = true;
    for (const [id, held] of this.pending) {
      this.resolve(id);
      if (cancel) held.respond(held.deny);
    }
  }
}
