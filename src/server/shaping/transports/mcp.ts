import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtempSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { readToken } from "@shared/harness-runtime.mjs";
import { canonicalJson, SHAPING_LIMIT_RANGES, type ShapingContext, type ShapingRequest } from "@shared/shaping.ts";
import { executableLocator } from "../../executables/locator.ts";
import { cappedFetch, fetchOnOrigin, ResponseCapError } from "../../origin-fetch.ts";
import { holdsResolvedValue, type ResolvedValue } from "../references.ts";
import { carriedEnvName, carriedHeaders, carriedMeta, withoutCarriedHeaders } from "./carriers.ts";
import { GroupStdioTransport, StdinClosedError, StdioMessageCapError } from "./group-stdio.ts";
import {
  credentialBearingValues, folderCommand, receivedValues, redactReceived, removeScratch, scrubChildOutput, shaperCommandEnv, stderrMargin, withTimeout,
  type ReceivedValues,
} from "./command.ts";
import {
  callHeaders, callSignal, dataReply, egressRefusal, failure, MCP_OWNED_HEADERS, quoted, REMOTE_REPLY_BYTES, requestFailure, seconds,
  noteSignInRefused, SIGN_IN_REFUSED_REPLY, signInFor, withoutOwnedHeaders, type SignInGrant,
} from "./remote.ts";
import type { ShaperOf, ShapingTransport, TransportContext, TransportReply } from "./types.ts";
import type { GuidanceSelectorArguments } from "../guidance/snapshot.ts";
import { guidanceErrorName } from "@shared/guidance-matching.ts";

/**
 * The `mcp` transport: one `tools/call` per repository on an MCP server, started as a local
 * process or reached over streamable HTTP. The server is connected once per shaping run, shared
 * by every call of the run that names the same server, and closed when the run ends.
 *
 * Every message from the server is capped at 256 KiB while it is received, the cap an `http` body
 * has: over stdio one line at a time (`GroupStdioTransport`), over streamable HTTP through a `fetch` that stops
 * reading a body, or one event of an event stream, at the cap. Either way the call answers
 * `failed` at once, naming the cap, the server is closed and nothing over the cap is parsed.
 */

// ---------------------------------------------------------------------------------------------
// What the tool is called with

/** The words the block writes for a value that is absent, which a present value must not read as. */
const ABSENT_WORDS = new Set(["none", "undeclared"]);

/**
 * One present value on one line of the folded block, so that it reads back as exactly itself. A
 * plain value is written as it is. One that could be mistaken for something else is written as a
 * JSON string: one that is an absent-value word (a branch named `none`), one holding a backslash,
 * a quote or a line break (so `Two` and a newline and `lines` never reads the same as a literal
 * backslash and `n`), and one holding the `,` `(` `)` that separate fields on its line. Line and
 * paragraph separators are escaped too, so no value can start a line of its own.
 */
function inline(value: string): string {
  const plain = !ABSENT_WORDS.has(value) && !/[\\"\r\n\u2028\u2029,()]/.test(value) && !/^\s|\s$/.test(value);
  return plain ? value : JSON.stringify(value).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

/** A value that may be absent: `none` when it is, always unquoted, and the value otherwise. */
function orNone(value: string | null | undefined): string {
  return value ? inline(value) : "none";
}

/**
 * The fixed block `folded` mode appends to the prompt: every field of the request's `context`
 * except local paths, one line each. Pure, so a test pins its text, and a test that walks the
 * context schema fails when a field has no line here.
 */
export function foldedContextBlock(context: ShapingContext): string {
  const harness = `${orNone(context.harness)}${context.runtime ? ` (${inline(context.runtime)})` : ""}`;
  const afterWork = context.afterWork
    ? `${orNone(context.afterWork.name)} (workflow ${orNone(context.afterWork.workflowId)})`
    : "none";
  const caller = `${context.caller.user ? inline(context.caller.user) : "undeclared"} (agent ${orNone(context.caller.agent)}, conversation ${orNone(context.caller.conversation)})`;
  const repositories = context.repositories.map((repo) =>
    `${repo.slot} ${inline(repo.name)} (${repo.role}, branch ${orNone(repo.branch)}, base ${orNone(repo.baseSha)})`).join(", ");
  return [
    "Task context from Mission Control:",
    `- Task: ${orNone(context.taskId)}`,
    `- Title: ${orNone(context.title)}`,
    `- Kind: ${orNone(context.kind)}`,
    `- Harness: ${harness}`,
    `- After-work step: ${afterWork}`,
    `- Labels: ${context.labels.length > 0 ? context.labels.map(inline).join(", ") : "none"}`,
    `- Priority: ${orNone(context.priority)}`,
    `- Caller: ${caller}`,
    `- This call is about: ${context.target}`,
    `- Repositories: ${repositories || "none"}`,
    // A route request only (D13): the selected entries that reached the section for this repository.
    ...(context.guidance
      ? [`- Selected guidance: ${context.guidance.length > 0
        ? context.guidance.map((entry) => `${inline(entry.shaper)} ${inline(entry.id)}`).join(", ")
        : "none"}`]
      : []),
  ].join("\n");
}

/**
 * The tool's arguments. `folded`: exactly FR-02's `{ task, repo, version? }`, with the context
 * block after the prompt. `argument`: the prompt alone and the whole `context` as a fourth. Either
 * way the complete collected input reaches the tool, and `repo` never carries a path.
 */
export function mcpToolArguments(
  request: ShapingRequest,
  delivery: "folded" | "argument",
  guidance?: GuidanceSelectorArguments,
): Record<string, unknown> {
  const base = mcpBaseArguments(request, delivery);
  // The guidance selector's own inputs never replace the request's: `task`, `repo` and `version` stay as built.
  if (!guidance) return base;
  const extra = Object.fromEntries(Object.entries(guidance).filter(([name]) => !Object.hasOwn(base, name) && name !== "context"));
  return { ...base, ...extra };
}

function mcpBaseArguments(request: ShapingRequest, delivery: "folded" | "argument"): Record<string, unknown> {
  const repo = {
    name: request.repo.name,
    ...(request.repo.facts ? { facts: request.repo.facts } : {}),
    ...(request.repo.summary !== undefined ? { summary: request.repo.summary } : {}),
  };
  const version = request.version !== undefined ? { version: request.version } : {};
  if (delivery === "argument") return { task: request.task, repo, ...version, context: request.context };
  const block = foldedContextBlock(request.context);
  return { task: request.task ? `${request.task}\n\n${block}` : block, repo, ...version };
}

// ---------------------------------------------------------------------------------------------
// One connection per run

interface Connection {
  client: Client;
  /** Rejects when the connection failed or closed, with the reason the calls on it answer. */
  readonly lost: Promise<never>;
  /** Why the connection was lost, once it was. */
  readonly failure: string | null;
  /** Whether a named value was scrubbed from that reason before it was kept. */
  readonly failureRedacted: boolean;
  /** Values the server was handed, scrubbed from whatever it sends back. */
  readonly resolved: readonly ResolvedValue[];
  /** Whether the server answered any request of a signed-in connection `401`. Always false for one that is not. */
  readonly unauthorized: boolean;
}

interface Opened {
  connection: Promise<Connection>;
}

const CLIENT_INFO = { name: "mission-control-task-shaping", version: "1" };
/** How long ending a streamable-HTTP session may take before the client is closed anyway. */
const END_SESSION_MS = 2_000;

function capReason(): string {
  return `A message from the MCP server was larger than ${REMOTE_REPLY_BYTES / 1024} KiB, so it was not read and the server was closed.`;
}

/** Whether an error is one stdio message passing the cap the transport was given. */
function stdioOverflow(error: unknown): boolean {
  return error instanceof StdioMessageCapError;
}

/** A lost-connection latch: `fail` settles `lost` once, and every later call sees the first reason. */
function latch(): { lost: Promise<never>; fail(reason: string, redacted?: boolean): void; readonly failure: string | null; readonly redacted: boolean } {
  let failure: string | null = null;
  let marked = false;
  let reject!: (error: Error) => void;
  const lost = new Promise<never>((_resolve, rejectLost) => { reject = rejectLost; });
  lost.catch(() => {});
  return {
    lost,
    fail(reason, redacted = false) {
      if (failure !== null) return;
      failure = reason;
      marked = redacted;
      reject(new Error(reason));
    },
    get failure() { return failure; },
    get redacted() { return marked; },
  };
}

/** The key one server is shared under for the rest of a run. */
function connectionKey(shaper: ShaperOf<"mcp">, ctx: TransportContext, headers: Readonly<Record<string, string>> | null): string {
  return `mcp\u0000${canonicalJson(shaper.transport.server)}\u0000${ctx.root ?? ""}\u0000${headers ? canonicalJson(headers) : ""}`;
}

/** How much of a local server's stderr is kept for a diagnostic, before the redaction margin. */
const STDERR_KEEP_CHARS = 4_000;

/** How long after a reply stream ends its reply may still be on its way through the client's parser. */
const REPLY_SETTLE_MS = 100;

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** The JSON-RPC id and method of the request a POST body carries, when it is one. */
function requestOf(body: unknown): { id: string | number; method: string } | null {
  if (typeof body !== "string") return null;
  try {
    const message = JSON.parse(body) as { id?: unknown; method?: unknown };
    return typeof message.method === "string" && (typeof message.id === "string" || typeof message.id === "number")
      ? { id: message.id, method: message.method }
      : null;
  } catch {
    return null;
  }
}

/**
 * The call a request belongs to. `callMcp` runs each `tools/call` inside its own store, and the
 * client sends the request from within it, so the `fetch` that carries it knows which call to
 * tell when its response stream ends early, with nothing added to what the server receives.
 */
const pendingCall = new AsyncLocalStorage<{
  fail(reason: string): void;
  requestId?: string | number;
  /** Aborted once the call has settled, however it settled: its own HTTP streams end with it. */
  signal?: AbortSignal;
}>();

/**
 * The handshake a request belongs to, as `pendingCall` is for a call. `openHttp` runs `connect`
 * inside it, so the `initialize` POST records its id here and a stream the SDK resumes for it is
 * watched for the handshake. `done` is set once `connect` has settled: the shared GET stream is
 * also started from inside it, and a reconnection of that stream must not read as a resumed
 * `initialize`.
 */
const pendingHandshake = new AsyncLocalStorage<{ requestId?: string | number; done: boolean }>();

/**
 * Which events of one SSE stream make it resumable, read as the text arrives. The SDK resumes from
 * the id of an event its parser dispatched: one ended by a blank line, with a data line, whose own
 * `id` is not empty. Only newly arrived text is scanned for line endings, and an unfinished line is
 * kept in pieces until its ending arrives, so a long line delivered in small chunks is examined
 * once per character rather than once per chunk.
 */
export function sseResumeTracker(): { readonly resumable: boolean; feed(text: string): void } {
  let pieces: string[] = [];
  // The previous text ended on a CR: an LF that opens the next completes that CRLF.
  let skipLf = false;
  let resumable = false;
  let eventId: string | undefined;
  let eventHasData = false;
  const line = (text: string) => {
    if (text === "") {
      if (eventHasData && eventId) resumable = true;
      eventId = undefined;
      eventHasData = false;
      return;
    }
    const colon = text.indexOf(":");
    const field = colon === -1 ? text : text.slice(0, colon);
    const value = colon === -1 ? "" : text.slice(text[colon + 1] === " " ? colon + 2 : colon + 1);
    if (field === "data") eventHasData = true;
    else if (field === "id") eventId = value.includes("\u0000") ? undefined : value;
  };
  return {
    get resumable() { return resumable; },
    feed(chunk: string): void {
      let text = chunk;
      if (skipLf && text.length > 0) {
        if (text.startsWith("\n")) text = text.slice(1);
        skipLf = false;
      }
      if (text.length === 0) return;
      skipLf = text.endsWith("\r");
      const ending = /\r\n|\r|\n/g;
      let start = 0;
      for (let match = ending.exec(text); match; match = ending.exec(text)) {
        const rest = text.slice(start, match.index);
        line(pieces.length > 0 ? pieces.join("") + rest : rest);
        pieces = [];
        start = match.index + match[0].length;
        if (resumable) return;
      }
      if (start < text.length) pieces.push(text.slice(start));
    },
  };
}

/**
 * A request, `initialize` or `tools/call`, answered `202 Accepted`. That status carries no body and
 * is for notifications and responses only (MCP streamable HTTP): the SDK accepts it and goes on
 * waiting for a reply that can never come, so the handshake or call would wait out its budget.
 */
class AcceptedRequestError extends Error {
  constructor() {
    super("The MCP server answered a request with 202 Accepted, which carries no reply.");
    this.name = "AcceptedRequestError";
  }
}

/**
 * The reason for a reply that is not JSON, not a JSON-RPC message, or no reply at all where one is
 * owed. Fixed text: a parser's message quotes a cut-down excerpt of what it read, which can hold a
 * piece of a header value no search for the whole value finds, so it is never quoted.
 */
function malformedReason(error: unknown): string | null {
  if (error instanceof AcceptedRequestError) return error.message;
  if (error instanceof SyntaxError) return "The MCP server sent a reply that is not JSON.";
  if (error instanceof Error && error.name === "ZodError") return "The MCP server sent JSON that is not a JSON-RPC message.";
  return null;
}

/** Why a streamable-HTTP connection is gone when nothing more specific is known. */
const CLOSED_REASON = "The MCP server closed the connection.";

/** What a call answers when its own response stream ended before its reply. */
const INTERRUPTED_REASON = "The MCP server's response stream ended before the reply arrived.";

/**
 * A `fetch` that reports a request whose own successful event stream ends, or breaks, without
 * its reply having arrived shortly after: `answered` says whether it did. A `tools/call` tells
 * only the call it belongs to, so the shared connection and its other calls carry on; the
 * handshake's `initialize` fails the connection, which cannot be used without it. Only a POST
 * that carries a request and is answered with an event stream is watched; a JSON reply that
 * breaks already fails its request where the client reads it.
 */
/**
 * Which watched requests have had their reply. Only a request whose own response stream is open is
 * tracked, and its entry goes when that stream ends, so a stale or unsolicited reply, or one for a
 * request id not yet in flight, is never recorded and cannot mark a later request as answered.
 */
function replyTracker() {
  const awaiting = new Set<string | number>();
  const answered = new Set<string | number>();
  return {
    watch(id: string | number): void { awaiting.add(id); answered.delete(id); },
    record(id: string | number): void { if (awaiting.has(id)) answered.add(id); },
    /** Stop tracking `id`, and say whether its reply arrived while it was watched. */
    settle(id: string | number): boolean {
      const replied = answered.has(id);
      awaiting.delete(id);
      answered.delete(id);
      return replied;
    },
  };
}
type ReplyTracker = ReturnType<typeof replyTracker>;

function watchReplyStreams(base: FetchLike, replies: ReplyTracker, handshakeInterrupted: () => void): FetchLike {
  return async (input, init) => {
    const call = pendingCall.getStore();
    const handshake = pendingHandshake.getStore();
    const request = requestOf(init?.body);
    // A resumed stream: the GET the SDK sends with the last event id it saw, to resume a call's
    // POST stream. It has no body naming its request, so the request is the call's, from its context.
    const resumedGet = request === null && (init?.method ?? "GET").toUpperCase() === "GET" && new Headers(init?.headers).has("last-event-id");
    const resuming = resumedGet && call?.requestId !== undefined;
    // The same for the handshake: a stream resumed for `initialize` while the handshake is under way.
    const resumingHandshake = resumedGet && !call && handshake !== undefined && !handshake.done && handshake.requestId !== undefined;
    // The call's own requests, its `tools/call` and a resumed stream for it, end when the call
    // does: a call that timed out releases its stream at once, while the connection and every
    // other call on it go on. Notifications, such as the SDK's cancellation, are not tied to it.
    const owned = call?.signal && (request?.method === "tools/call" || resuming) ? call.signal : null;
    const signal = owned ? (init?.signal ? AbortSignal.any([init.signal, owned]) : owned) : init?.signal;
    const response = await base(input, signal === init?.signal ? init : { ...init, signal });
    // A message with an id is a request and is owed a reply: a `202` for one is refused at once.
    // Notifications, which carry no id, are still accepted with it.
    if (request !== null && response.status === 202) {
      await response.body?.cancel().catch(() => {});
      throw new AcceptedRequestError();
    }
    // The call's own request, so that a stream the SDK resumes for it later is watched for it too.
    if (call && request?.method === "tools/call") call.requestId = request.id;
    if (handshake && !handshake.done && request?.method === "initialize") handshake.requestId = request.id;
    let watched = request;
    if (resumingHandshake && handshake?.requestId !== undefined) {
      // As for a call: nothing to resume, so the handshake's reply can no longer arrive.
      if (response.status === 405) { handshakeInterrupted(); return response; }
      watched = { id: handshake.requestId, method: "initialize" };
    }
    if (resuming && call?.requestId !== undefined) {
      // A server that offers no stream to resume answers 405, which the SDK takes as nothing to
      // wait for: the call's reply can no longer arrive, so the call fails now, not at its deadline.
      if (response.status === 405) { call.fail(INTERRUPTED_REASON); return response; }
      watched = { id: call.requestId, method: "tools/call" };
    }
    const stream = response.ok && (response.headers.get("content-type") ?? "").toLowerCase().startsWith("text/event-stream");
    if (watched === null || !stream || !response.body) return response;
    const { id, method } = watched;
    const source = response.body.getReader();
    // A stream that carried an event id is resumable: the server may close it before replying
    // and the client resumes it from that id (MCP 2025-11-25), so its end is left to the client
    // and the call's own budget. Only a stream with no id fails its call when it ends early.
    const decoder = new TextDecoder();
    const tracker = sseResumeTracker();
    replies.watch(id);
    const ended = () => setTimeout(() => {
      if (replies.settle(id) || tracker.resumable) return;
      if (method === "initialize") handshakeInterrupted();
      else call?.fail(INTERRUPTED_REASON);
    }, REPLY_SETTLE_MS);
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        let read: ReadableStreamReadResult<Uint8Array>;
        try { read = await source.read(); } catch (error) { ended(); controller.error(error); return; }
        if (read.done) { ended(); controller.close(); return; }
        if (!tracker.resumable) tracker.feed(decoder.decode(read.value, { stream: true }));
        controller.enqueue(read.value);
      },
      cancel(reason) { return source.cancel(reason); },
    });
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
}

/**
 * Record the id of every reply the transport delivers. Set before the client connects: the client
 * keeps a handler already on the transport and calls it before its own for every message.
 */
function observeReplies<Message>(transport: { onmessage?: (message: Message) => void }, replies: ReplyTracker): void {
  transport.onmessage = (message: Message) => {
    const reply = message as { id?: unknown; method?: unknown } | null;
    if (reply && reply.method === undefined && (typeof reply.id === "string" || typeof reply.id === "number")) replies.record(reply.id);
  };
}

/** Every value in `lists`, each name and value once. */
function mergeResolved(...lists: ReadonlyArray<readonly ResolvedValue[]>): ResolvedValue[] {
  const seen = new Set<string>();
  return lists.flat().filter(({ name, value }) => {
    const key = `${name}\u0000${value}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * How long a shared handshake may take: the longest step there is, not any one call's budget.
 * Every call waits on it only for its own budget (`untilAborted`), so a call that opened the
 * connection with a short budget cannot fail a call with a longer one that joined it, and the
 * run's end closes the client, which stops a handshake still going. No wall clock is read.
 */
function handshakeMs(): number {
  return SHAPING_LIMIT_RANGES.deadlineMs.max;
}

async function openStdio(shaper: ShaperOf<"mcp">, ctx: TransportContext): Promise<Connection> {
  const server = shaper.transport.server;
  if (server.type !== "stdio") throw new Error("not a stdio server");
  const [{ Client: McpClient }, framing] = await Promise.all([
    import("@modelcontextprotocol/sdk/client/index.js"),
    import("@modelcontextprotocol/sdk/shared/stdio.js"),
  ]);
  // The `command` transport's environment and rules: scrubbed, plus only the variables the shaper
  // names, with the launch's trace context and work unit id. One process per run, so the run's.
  const env = shaperCommandEnv(process.env, server.env, readToken(), ctx.trace, ctx.workUnitId);
  let command = server.command;
  if (command.startsWith("./")) {
    const located = folderCommand(command, ctx.root);
    if ("problem" in located) throw new UnavailableError(located.problem);
    command = located.path;
  }
  const scratch = mkdtempSync(join(tmpdir(), "mission-shaper-mcp-"));
  const executable = await executableLocator.resolveCommand(command, { env, cwd: scratch }).catch(() => null);
  if (!executable) {
    void removeScratch(scratch);
    throw new UnavailableError(`The command "${server.command}" was not found.`);
  }
  // Resolution can wait, and the run can end meanwhile. Its cleanup has already run, so a server
  // started now would have nothing to stop it: none is started.
  if (ctx.scope.closed) {
    void removeScratch(scratch);
    throw new UnavailableError("The shaping run ended before the MCP server could start.");
  }
  // A value the operator named in `env` is a credential the server may echo, as it is for a
  // `command` shaper: removed from replies under its name, and from every diagnostic.
  const credentials = credentialBearingValues(executable.env);
  const named: ResolvedValue[] = [
    ...server.env.filter((name) => !carriedEnvName(name)).flatMap((name) => {
      // The child environment's own string only: an unset `constructor` must not read the
      // inherited function, which scrubbing would then call string methods on.
      const value = Object.hasOwn(executable.env, name) ? executable.env[name] : undefined;
      return typeof value === "string" && value !== "" ? [{ name, value }] : [];
    }),
    ...credentials,
  ];
  const inherited = receivedValues(executable.env, server.env);
  const received: ReceivedValues = {
    values: [...new Set([...inherited.values, ...credentials.map(({ value }) => value)])].sort((a, b) => b.length - a.length),
    named: new Set([...inherited.named, ...credentials.map(({ value }) => value)]),
  };
  const state = latch();
  // In a process group of its own, as a `command` shaper runs, so closing the connection stops
  // every helper the server started too; and with exactly the filtered environment, which every
  // diagnostic is redacted against, with nothing of the SDK's inherited defaults added beneath it.
  const transport = new GroupStdioTransport({
    command: executable.path,
    args: server.args,
    env: executable.env,
    cwd: scratch,
    maxBufferSize: REMOTE_REPLY_BYTES,
  }, framing);
  // Kept a value's length beyond the tail it needs, as the `command` transport keeps it: once the
  // front is cut, a value cut there survives only as a piece no search recognises, so that
  // margin is dropped in the original text's positions before anything is recorded.
  let stderr = "";
  let stderrCut = false;
  // As wide as the `command` transport keeps it, for the longest spelling of any passed value.
  const margin = stderrMargin(received, named);
  // Decoded as a stream, as the `command` transport decodes it: a character split across two
  // chunks is kept whole, so a non-ASCII value the child received still matches when redacted.
  const stderrDecoder = new StringDecoder("utf8");
  transport.stderr?.on("data", (chunk: Buffer) => {
    const joined = stderr + stderrDecoder.write(chunk);
    const keep = STDERR_KEEP_CHARS + margin.chars;
    if (joined.length > keep) stderrCut = true;
    stderr = joined.slice(-keep);
  });
  // What the child wrote, scrubbed as the `command` transport scrubs its stderr, and only then cut.
  const scrubDiagnostic = (text: string, dropBefore = 0): string => scrubChildOutput(text, received, named, dropBefore);
  // A passed value with inner whitespace can be spelled with any amount of whitespace there, so
  // no margin bounds where a spelling cut at the front of the buffer ends. Once the buffer is cut,
  // its stderr is then not quoted at all, as it is not when the margin a spelling needs is over the cap.
  const unsafeCut = () => stderrCut && (!margin.covers || named.some(({ value }) => /\s/.test(value)));
  const tail = (): string => {
    if (unsafeCut()) return ". Its stderr is not quoted: it was too long to scrub safely.";
    const text = scrubDiagnostic(stderr, stderrCut ? margin.chars : 0).slice(-500);
    return text ? `: ${text}` : ".";
  };
  const client = new McpClient(CLIENT_INFO, { capabilities: {} });
  transport.onerror = (error) => {
    if (stdioOverflow(error)) {
      state.fail(capReason());
      // Stopped now, not when the run ends: a server that overflowed stays useless.
      void client.close().catch(() => {});
      return;
    }
    // A server that stopped reading its stdin can receive no request: the connection is lost, so
    // a waiting call answers now rather than at its deadline.
    if (error instanceof StdinClosedError) {
      state.fail(error.message);
      void client.close().catch(() => {});
      return;
    }
    // A line on stdout that is not an MCP message: the stream is no longer one the client can
    // trust, and a call waiting on it would only time out. The parser's message quotes a cut-down
    // excerpt of the line, which can hold a piece of a value no search for the whole value finds,
    // so the reason is fixed text and never quotes the line.
    if (error instanceof SyntaxError) {
      state.fail("The MCP server wrote a line on stdout that is not JSON, so it is not an MCP message.");
      void client.close().catch(() => {});
    } else if (error instanceof Error && error.name === "ZodError") {
      state.fail("The MCP server wrote a JSON line on stdout that is not a JSON-RPC message.");
      void client.close().catch(() => {});
    }
  };
  const stderrNamed = () => holdsResolvedValue(stderr, named) || holdsResolvedValue(stderr.replace(/\s+/g, " "), named);
  transport.onclose = () => state.fail(`The MCP server exited${tail()}`, stderrNamed());
  ctx.scope.defer(async () => {
    try { await client.close(); } finally { await removeScratch(scratch, (text) => redactReceived(text, received)); }
  });
  try {
    // Raced against the latch: an overflow or an exit during the handshake answers at once.
    await Promise.race([client.connect(transport, { timeout: handshakeMs() }), state.lost]);
  } catch (error) {
    if (state.failure) throw new ConnectError(state.failure, state.redacted);
    // The SDK's message can carry what the server wrote, which can repeat anything in its
    // environment, so the whole sentence is scrubbed of every value the child received.
    const said = `The MCP server did not complete its handshake: ${requestFailure(error)}`;
    const marked = holdsResolvedValue(said, named) || stderrNamed();
    throw new ConnectError(`${scrubDiagnostic(said)}${tail()}`, marked);
  }
  return {
    client, lost: state.lost, get failure() { return state.failure; }, get failureRedacted() { return state.redacted; }, resolved: named, unauthorized: false,
  };
}

/**
 * `base`, telling `noted` of every response with status 401, read from the response itself:
 * without an auth provider the SDK reports one only as an error whose text is its own.
 */
function notingUnauthorized(base: FetchLike, noted: () => void): FetchLike {
  return async (input, init) => {
    const response = await base(input, init);
    if (response.status === 401) noted();
    return response;
  };
}

async function openHttp(
  shaper: ShaperOf<"mcp">,
  ctx: TransportContext,
  http: RemoteCall,
): Promise<Connection> {
  const { headers, resolved } = http;
  const server = shaper.transport.server;
  if (server.type !== "http") throw new Error("not an http server");
  const [{ Client: McpClient }, { StreamableHTTPClientTransport }] = await Promise.all([
    import("@modelcontextprotocol/sdk/client/index.js"),
    import("@modelcontextprotocol/sdk/client/streamableHttp.js"),
  ]);
  // The imports can wait, and the run can end meanwhile. Its cleanup has already run, so a
  // handshake started now would send the configured headers for a run nobody is waiting on.
  if (ctx.scope.closed) throw new UnavailableError("The shaping run ended before the MCP server could be reached.");
  const state = latch();
  const url = new URL(server.url);
  // The configured headers ride every request, only to the server's origin; the launch's trace
  // context and work unit id ride every request through `requestInit`, created once for the run.
  // `headers` already holds the carried ones beside the configured; only the configured go here.
  // They are set over the client's own on every request, so any the client owns are left out.
  const configured = withoutOwnedHeaders(withoutCarriedHeaders(headers), MCP_OWNED_HEADERS);
  // A redirect that would resend a request as a GET without its body is refused, not followed.
  const onOrigin = (input: string | URL | Request, init?: RequestInit) =>
    fetchOnOrigin(url.origin, configured, input, { ...init, credentials: "omit" }, undefined, { keepMethod: true });
  // A signed-in connection watches every one of its requests, the handshake's, a call's and the
  // shared stream's, for a `401`: each carries the same token. The first one tells the service
  // at once, so a refresh starts even when no call is waiting, and closes the connection, so no
  // later call of the run sends the refused token on it. One that is not signed in is not watched.
  let unauthorized = false;
  const refused = (grant: SignInGrant) => () => {
    if (unauthorized) return;
    unauthorized = true;
    noteSignInRefused(grant);
    state.fail(SIGN_IN_REFUSED_REPLY.reason);
    void client.close().catch(() => {});
  };
  const sent = http.signIn ? notingUnauthorized(onOrigin, refused(http.signIn)) : onOrigin;
  const connectError = (message: string, redacted: boolean) => new ConnectError(message, redacted, unauthorized);
  const capped = cappedFetch(sent, REMOTE_REPLY_BYTES, (_error: ResponseCapError) => {
    state.fail(capReason());
    void client.close().catch(() => {});
  });
  // A request's reply can arrive on its own response stream. One that ends, or breaks, before
  // the reply came leaves its call waiting for an answer that will never come, while the
  // transport stays open: that call answers at once (`watchReplyStreams`), and only a broken
  // handshake fails the connection.
  const replies = replyTracker();
  const interrupted = () => {
    state.fail(INTERRUPTED_REASON);
    void client.close().catch(() => {});
  };
  const transport = new StreamableHTTPClientTransport(url, {
    fetch: watchReplyStreams(capped, replies, interrupted),
    requestInit: { headers: carriedHeaders(ctx.trace, ctx.workUnitId) },
    // A resumable stream gets two short attempts to resume, within its call's budget; a stream
    // that is not resumable is never retried, and its call answers at once.
    reconnectionOptions: { maxRetries: 2, initialReconnectionDelay: 250, maxReconnectionDelay: 1_000, reconnectionDelayGrowFactor: 2 },
  });
  transport.onclose = () => state.fail(CLOSED_REASON);
  // A malformed event on a response stream reaches only `onerror`: the call it carried would wait
  // out its budget. A message on one call's own response, its JSON body or an event of its stream
  // (resumed or not), is read in that call's context, so that call alone fails with the fixed
  // reason and the others on the connection go on. One on the handshake or on the shared stream
  // belongs to no call: the connection fails, and the next call reconnects.
  transport.onerror = (error) => {
    // A request answered 202 rejects that request itself, which says so in its own place: the
    // handshake or the call. The connection is not failed over it here.
    if (error instanceof AcceptedRequestError) return;
    const call = pendingCall.getStore();
    // The SDK gave up resuming a call's stream, or the handshake's: its reply can no longer arrive.
    if (error instanceof Error && error.message.startsWith("Maximum reconnection attempts")) {
      if (call) { call.fail(INTERRUPTED_REASON); return; }
      const handshake = pendingHandshake.getStore();
      if (handshake && !handshake.done) { interrupted(); return; }
    }
    const malformed = malformedReason(error);
    if (!malformed) return;
    if (call) { call.fail(malformed); return; }
    state.fail(malformed);
    void client.close().catch(() => {});
  };
  observeReplies(transport, replies);
  const client = new McpClient(CLIENT_INFO, { capabilities: {} });
  ctx.scope.defer(async () => {
    if (state.failure === null) {
      await withTimeout(transport.terminateSession().catch(() => {}), END_SESSION_MS, new AbortController().signal);
    }
    await client.close();
  });
  const handshake = { done: false } as { requestId?: string | number; done: boolean };
  const connecting = pendingHandshake.run(handshake, () => client.connect(transport, { timeout: handshakeMs() }));
  void connecting.then(() => { handshake.done = true; }, () => { handshake.done = true; });
  try {
    await Promise.race([connecting, state.lost]);
  } catch (error) {
    // A failed `initialize` makes the client close its transport before `connect` rejects, so the
    // latch can hold the generic close first. The handshake's own error says why; a specific
    // failure on the latch, an oversized message or a broken stream, says it better.
    if (state.failure && state.failure !== CLOSED_REASON) throw connectError(state.failure, state.redacted);
    const cause = await connecting.then(() => error, (reason: unknown) => reason);
    const malformed = malformedReason(cause);
    if (malformed) throw connectError(`The MCP server did not complete its handshake: ${malformed}`, false);
    // The SDK's message can carry the server's own reply body, which can echo a header value
    // in any spelling: scrubbed the way a tool error is, escapes and spacing included.
    const detail = quoted(requestFailure(cause), resolved);
    throw connectError(`The MCP server did not complete its handshake: ${detail.text}`, detail.redacted);
  }
  return {
    client, lost: state.lost, get failure() { return state.failure; }, get failureRedacted() { return state.redacted; }, resolved,
    get unauthorized() { return unauthorized; },
  };
}

/** A connection that could not be opened because of the shaper's own config, not the server. */
class UnavailableError extends Error {}

/**
 * A connection that failed, with a reason already scrubbed, whether a named value was removed
 * from it, and whether a signed-in connection was answered `401` on the way.
 */
class ConnectError extends Error {
  constructor(message: string, readonly redacted: boolean, readonly unauthorized = false) {
    super(message);
  }
}

/**
 * What a streamable-HTTP call sends: the configured headers resolved, the carriers, and for a
 * signed-in shaper its bearer header, with every value to scrub from what comes back.
 */
interface RemoteCall {
  headers: Record<string, string>;
  resolved: ResolvedValue[];
  /** The sign-in whose token `headers` carries, so a `401` is noted, or null. */
  signIn: SignInGrant | null;
}

/**
 * The run's connection to this shaper's server, opened by the first call that needs it and shared
 * by every later one. A connection that failed or was lost is forgotten, so the next call of the
 * run opens a fresh one rather than answering with the old failure.
 */
function connectionFor(
  shaper: ShaperOf<"mcp">,
  ctx: TransportContext,
  http: RemoteCall | null,
): Promise<Connection> {
  // A sign-in token is one of the headers, so a changed token opens a connection of its own.
  const key = connectionKey(shaper, ctx, http?.headers ?? null);
  const existing = ctx.scope.shared.get(key) as Opened | undefined;
  if (existing) return existing.connection;
  const connection = http ? openHttp(shaper, ctx, http) : openStdio(shaper, ctx);
  const opened: Opened = { connection };
  ctx.scope.shared.set(key, opened);
  const forget = () => { if (ctx.scope.shared.get(key) === opened) ctx.scope.shared.delete(key); };
  connection.then((open) => open.lost.catch(forget), forget);
  return connection;
}

/** `pending`, or a rejection the moment `signal` aborts. */
function untilAborted<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    pending.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (error: unknown) => { signal.removeEventListener("abort", onAbort); reject(error); },
    );
  });
}

/** The text a tool put in its content, for a reply or an error. */
function contentText(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  return content.flatMap((item) =>
    item && typeof item === "object" && (item as { type?: unknown }).type === "text" && typeof (item as { text?: unknown }).text === "string"
      ? [(item as { text: string }).text]
      : []);
}

/**
 * A shaper whose server carries the `auth` marker asks the sign-in service first: without a token
 * it is not called, and with one the token rides every request of the connection as a bearer
 * header, to the server's origin only, and is scrubbed from every reply and reason. A `401` to
 * any request of the connection, during the handshake, the call or between calls, tells the
 * service once when it arrives and closes the connection, and every call on it answers
 * `unavailable`; none is retried. A shaper with no marker is not
 * touched: its `401` is `failed`, as it always was.
 */
export const callMcp: ShapingTransport<"mcp"> = (request, shaper, ctx) => callMcpAs(request, shaper, ctx, null);

/**
 * A call of another tool on the same server, with the same connection rules: the egress rule,
 * the sign-in, the caps, the scrubbing and the run's shared connection. Setup's catalog review
 * reads its pages this way, so it holds no second MCP client. `arguments` are sent as given and
 * never carry the task, the repository or any collected context.
 */
export function callMcpTool(
  request: ShapingRequest,
  shaper: ShaperOf<"mcp">,
  ctx: TransportContext,
  tool: string,
  toolArguments: Record<string, unknown>,
): Promise<TransportReply> {
  return callMcpAs(request, shaper, ctx, { tool, arguments: toolArguments });
}

/** A tool and arguments that stand in for the shaper's own tool and the folded request. */
interface ToolOverride {
  tool: string;
  arguments: Record<string, unknown>;
}

async function callMcpAs(request: ShapingRequest, shaper: ShaperOf<"mcp">, ctx: TransportContext, override: ToolOverride | null): Promise<TransportReply> {
  const { server } = shaper.transport;
  let http: RemoteCall | null = null;
  let signIn: SignInGrant | null = null;
  if (server.type === "http") {
    const refused = egressRefusal(server.url);
    if (refused) return { kind: "unavailable", reason: refused };
    // Asked before any header is resolved: a marked shaper that is not signed in sends nothing.
    const asked = signInFor(shaper);
    if (asked && !asked.ok) return { kind: "unavailable", reason: asked.reason };
    signIn = asked;
    const resolution = callHeaders(server.headers, request, ctx, MCP_OWNED_HEADERS);
    if (!resolution.ok) return { kind: "unavailable", reason: resolution.reason };
    // The marker refuses a configured `authorization`, so the sign-in's header replaces nothing.
    http = signIn
      ? { headers: { ...resolution.headers, ...signIn.headers }, resolved: [...resolution.resolved, ...signIn.resolved], signIn }
      : { headers: resolution.headers, resolved: resolution.resolved, signIn: null };
  }
  const seen: Refusal = { connection: null, handshake: false };
  const reply = await callOnServer(request, shaper, ctx, http, seen, override);
  // The connection already told the service when the `401` arrived: the call only answers it.
  return signIn && (seen.handshake || seen.connection?.unauthorized) ? SIGN_IN_REFUSED_REPLY : reply;
}

/** Where a signed-in call could have been answered `401`: its connection's handshake, or the connection since. */
interface Refusal {
  connection: Connection | null;
  handshake: boolean;
}

/** One `tools/call` on the run's connection, opening it first when this call is the run's first to need it. */
async function callOnServer(
  request: ShapingRequest,
  shaper: ShaperOf<"mcp">,
  ctx: TransportContext,
  http: RemoteCall | null,
  seen: Refusal,
  override: ToolOverride | null = null,
): Promise<TransportReply> {
  const { contextDelivery } = shaper.transport;
  const tool = override?.tool ?? shaper.transport.tool;
  const signal = callSignal(ctx);
  const timedOut = () => ({ kind: "timed_out" as const, reason: `Timed out after ${seconds(ctx.timeoutMs)}.` });
  // A call already cancelled opens nothing: `connectionFor` starts a server or sends a handshake
  // with the resolved headers as soon as it is called, and `untilAborted` only stops the wait.
  if (signal.aborted) return timedOut();
  let connection: Connection;
  try {
    connection = await untilAborted(connectionFor(shaper, ctx, http), signal);
  } catch (error) {
    if (error instanceof UnavailableError) return { kind: "unavailable", reason: error.message };
    if (error instanceof ConnectError) {
      seen.handshake = error.unauthorized;
      return failure("failed", error.message, http?.resolved ?? [], error.redacted);
    }
    if (signal.aborted) return timedOut();
    return failure("failed", error instanceof Error ? error.message : String(error), http?.resolved ?? []);
  }
  seen.connection = connection;
  // This call's own resolved values as well as the connection's: two shapers can reach one
  // connection with the same header text built from different references, and each call scrubs
  // what it resolved itself.
  const resolved = mergeResolved(http?.resolved ?? [], connection.resolved);
  const meta = carriedMeta(ctx.trace, ctx.workUnitId);
  let result: Awaited<ReturnType<Client["callTool"]>>;
  // Settled when this call's own response stream ends before its reply, or carries a malformed
  // message; cancels the request too. The first reason stands.
  const stop = new AbortController();
  let interrupt!: (error: Error) => void;
  const interrupted = new Promise<never>((_resolve, reject) => { interrupt = reject; });
  interrupted.catch(() => {});
  const fail = (reason: string) => {
    if (stop.signal.aborted) return;
    const error = new Error(reason);
    interrupt(error);
    stop.abort(error);
  };
  // Aborted when the call settles, however it does: the call's own HTTP streams end with it.
  const settled = new AbortController();
  const callStreams = AbortSignal.any([signal, stop.signal, settled.signal]);
  try {
    result = await Promise.race([
      pendingCall.run({ fail, signal: callStreams }, () => connection.client.callTool(
        { name: tool, arguments: override ? override.arguments : mcpToolArguments(request, contextDelivery, ctx.guidanceArguments), ...(meta ? { _meta: meta } : {}) },
        undefined,
        { signal: AbortSignal.any([signal, stop.signal]), timeout: Math.max(1, ctx.timeoutMs) },
      )),
      connection.lost,
      interrupted,
    ]);
  } catch (error) {
    if (connection.failure) return failure("failed", connection.failure, resolved, connection.failureRedacted);
    if (stop.signal.aborted && !signal.aborted) return failure("failed", (stop.signal.reason as Error).message, resolved);
    if (signal.aborted || (error as { code?: unknown } | null)?.code === -32001) return timedOut();
    const malformed = malformedReason(error);
    if (malformed) return { kind: "failed", reason: malformed };
    const detail = quoted(requestFailure(error), resolved);
    return failure("failed", `The MCP call failed: ${detail.text}`, resolved, detail.redacted);
  } finally {
    settled.abort();
  }
  if (connection.failure) return failure("failed", connection.failure, resolved, connection.failureRedacted);
  if (result.isError === true) {
    const text = contentText(result.content).join(" ");
    const detail = quoted(text, resolved);
    const failed = failure("failed", `The tool returned an error${detail.text ? `: ${detail.text}` : "."}`, resolved, detail.redacted);
    // A contract error name such as `unknown_version` leads the text. Only a plain name is taken.
    const code = guidanceErrorName(text);
    return code && failed.kind === "failed" ? { ...failed, code } : failed;
  }
  const structured = result.structuredContent;
  if (structured && typeof structured === "object" && !Array.isArray(structured)) return dataReply(structured, resolved);
  const [text] = contentText(result.content);
  return dataReply(text ?? null, resolved);
}
