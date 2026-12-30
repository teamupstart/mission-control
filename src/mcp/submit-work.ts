import { V2_SUBMIT_LIMITS, type SubmitWorkInput, type SubmitWorkReply } from "@shared/workflow-v2/requests.ts";

type Request = (path: string, method: string, body?: unknown) => Promise<Response>;
interface Identity { env: unknown; sessionId: string | null | undefined; cwd: string }

export const SUBMIT_WORK_DESCRIPTION =
  "Submit your finished work to the V2 workflow bound to this session. Call it when the work is ready to be reviewed, " +
  "and again after you have made the changes a review asked for. Say what you did, what you checked and what you " +
  "couldn't do, and attach what shows it: screenshots, files, or commands with their exit code and output. Judges get " +
  "a copy of your checkout as it is at that moment, uncommitted files included, so stop editing first. The reply says " +
  "what happens next. Usually you end your turn, and the result comes to you as a message. If this session has no V2 " +
  "workflow, the reply says so and nothing is saved.";

/** Send a submission to the daemon, and put its answer in words. */
export async function submitWorkToDaemon(
  input: SubmitWorkInput, identity: Identity, request: Request,
): Promise<{ text: string; isError: boolean }> {
  const evidence = input.evidence?.map((item) => item.output === undefined ? item : { ...item, output: bounded(item.output) });
  try {
    const res = await request("/mcp/submit-work", "POST", { ...input, ...identity, ...(evidence ? { evidence } : {}) });
    if (!res.ok) return { text: `Your work was not submitted (${res.status}): ${await res.text()}`, isError: true };
    return { text: replyText((await res.json()) as SubmitWorkReply), isError: false };
  } catch (error) {
    return { text: `Your work was not submitted, because Mission Control couldn't be reached: ${String(error)}`, isError: true };
  }
}

/** The two ends of a very long output. The daemon shortens it further, and says so. */
function bounded(output: string): string {
  const max = V2_SUBMIT_LIMITS.outputChars;
  return output.length <= max ? output : `${output.slice(0, max / 4)}\n[cut]\n${output.slice(-(max * 3) / 4)}`;
}

function replyText(reply: SubmitWorkReply): string {
  const items = reply.evidence.map((item) =>
    `- ${item.item}: ${item.attached ? "attached" : "not attached"}${item.note ? `. ${item.note}` : ""}`);
  return [reply.message, items.length > 0 ? `Evidence:\n${items.join("\n")}` : "", reply.findings ?? ""].filter(Boolean).join("\n\n");
}
