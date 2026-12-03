import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { z } from "zod";
import { spawnSdkChild } from "./sdk/spawn-child.ts";
import { resolveBinPath } from "./util/exec.ts";

interface FactoryConnectionOptions {
  executable?: string;
  apiKey: string | undefined;
  /** Private Droid home. Reuse it when resuming a session. */
  home: string;
  cwd: string;
}

type Request = (method: string, params?: Record<string, unknown>) => Promise<unknown>;

interface FactorySessionOptions extends FactoryConnectionOptions {
  resumeId?: string;
}

interface FactorySession {
  id: string;
  cwd: string;
  request: Request;
}

const MAX_FRAME_CHARS = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;
const CLOSE_GRACE_MS = 1_000;

const frameSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.unknown().optional(),
  method: z.string().optional(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
});
const modelsSchema = z.object({
  models: z.array(z.object({ id: z.string().min(1), displayName: z.string() })).max(1000),
});
const initializedSchema = z.object({
  sessionId: z.string().min(1),
  worktree: z.object({ path: z.string().min(1) }).optional(),
});
const resumedSchema = z.object({ cwd: z.string().min(1) });
const directorySchema = z.object({ resolvedPath: z.string().min(1) });
const sessionOptions = { autoRejectPermissionRequests: true, disableBuiltinSkills: true };

/** One probe process, with serial JSON-RPC calls and no model turns. */
async function withFactoryTransport<T>(
  options: FactoryConnectionOptions,
  failure: string,
  operation: (request: Request) => Promise<T>,
): Promise<T> {
  const apiKey = options.apiKey?.trim();
  if (!apiKey) throw new Error("Set FACTORY_API_KEY before running the Factory SDK probe.");
  const execPath = await resolveBinPath(options.executable ?? "droid");
  if (!execPath) throw new Error("Droid CLI is unavailable. Install droid or supply its executable path.");

  const child = spawnSdkChild(execPath, ["exec", "--input-format", "stream-jsonrpc", "--output-format", "stream-jsonrpc"], {
    cwd: options.cwd,
    env: {
      HOME: options.home,
      TMPDIR: options.home,
      PATH: process.env.PATH,
      LANG: process.env.LANG,
      FACTORY_API_KEY: apiKey,
    },
  });
  let stopped = false;
  let pending: { id: string; resolve(result: unknown): void; reject(reason: Error): void } | undefined;
  const fail = () => {
    stopped = true;
    pending?.reject(new Error(failure));
  };
  const closed = new Promise<void>((resolve) => child.once("close", resolve));
  child.once("error", fail);
  child.once("close", fail);
  child.stdin.on("error", fail);
  child.stdout.on("error", fail);
  child.stderr.on("error", fail);
  child.stderr.resume();

  let buffer = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    if (stopped) return;
    buffer += chunk;
    let newline: number;
    while ((newline = buffer.indexOf("\n")) !== -1) {
      if (newline > MAX_FRAME_CHARS) return fail();
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      try {
        const frame = frameSchema.parse(JSON.parse(line));
        // Probe operations should never ask the caller for permission or input.
        if (frame.method && frame.id != null) return fail();
        const request = pending;
        if (!request || frame.id !== request.id) continue;
        if (frame.error !== undefined || frame.result === undefined) return fail();
        pending = undefined;
        request.resolve(frame.result);
      } catch {
        return fail();
      }
    }
    if (buffer.length > MAX_FRAME_CHARS) fail();
  });

  const request: Request = async (method, params = {}) => {
    if (stopped || pending) throw new Error(failure);
    const id = randomUUID();
    const timer = setTimeout(fail, REQUEST_TIMEOUT_MS);
    try {
      return await new Promise<unknown>((resolve, reject) => {
        pending = { id, resolve, reject };
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", factoryApiVersion: "1.0.0", type: "request", id, method, params }) + "\n");
      });
    } finally {
      clearTimeout(timer);
      pending = undefined;
    }
  };

  try {
    return await operation(request);
  } catch {
    // Protocol frames, launch failures and stderr can carry vendor or credential data.
    throw new Error(failure);
  } finally {
    child.stdin.end();
    const kill = setTimeout(() => {
      child.kill("SIGKILL");
      child.stdout.destroy();
      child.stderr.destroy();
    }, CLOSE_GRACE_MS);
    try {
      await closed;
    } finally {
      clearTimeout(kill);
    }
  }
}

export async function listFactoryModels(options: FactoryConnectionOptions) {
  return withFactoryTransport(
    options,
    "Factory model discovery failed. Check the Droid CLI version, API key, and network.",
    async (request) => modelsSchema.parse(await request("droid.list_models")).models,
  );
}

/** Bind one local Droid process to a verified checkout for the lifetime of the callback. */
export async function withFactorySession<T>(
  options: FactorySessionOptions,
  operation: (session: FactorySession) => Promise<T>,
): Promise<T> {
  const cwd = await realpath(options.cwd);
  const resumeId = options.resumeId;
  const failure = resumeId
    ? "Factory session resume failed or restored a different directory."
    : "Factory session creation or operation failed.";
  return withFactoryTransport({ ...options, cwd }, failure, async (request) => {
    let id: string;
    let reportedCwd: string | undefined;
    if (resumeId) {
      const result = await request("droid.load_session", { sessionId: resumeId, ...sessionOptions });
      id = resumeId;
      reportedCwd = resumedSchema.parse(result).cwd;
    } else {
      const result = await request("droid.initialize_session", { machineId: "default", cwd, ...sessionOptions });
      const session = initializedSchema.parse(result);
      id = session.sessionId;
      reportedCwd = session.worktree?.path;
    }
    try {
      if (reportedCwd === undefined) {
        // Droid only reports a path at initialization when it created a worktree.
        const result = await request("droid.change_working_directory", { workingDirectory: cwd });
        reportedCwd = directorySchema.parse(result).resolvedPath;
      }
      if (await realpath(reportedCwd) !== cwd) {
        throw new Error("Factory session opened in an unexpected directory.");
      }
      return await operation({ id, cwd, request });
    } finally {
      await request("droid.close_session");
    }
  });
}

export async function probeFactorySession(options: FactoryConnectionOptions): Promise<void> {
  const resumeId = await withFactorySession(options, async ({ id }) => id);
  await withFactorySession({ ...options, resumeId }, async () => {});
}
