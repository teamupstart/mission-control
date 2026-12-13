import type { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";

/**
 * Keeps the daemon's event loop off the disk: the writer's commits stop syncing, and a worker
 * thread checkpoints the write-ahead log and does the syncing.
 *
 * With SQLite's defaults every commit fsyncs the log (`synchronous=FULL`), and whichever commit
 * pushes the log past 1000 pages also copies it into the main file and syncs both before it
 * returns. On the daemon it returns to the event loop, so every request, stream and timer waits
 * on the disk. On a busy disk a single commit took over half a second, and a write burst repeats
 * the checkpoint every few megabytes. Checkpointing on another thread is not enough by itself.
 * When the disk is short of I/O capacity, the writer's per-commit fsync queues behind the
 * checkpoint's page writes. So the writer also runs at `synchronous=NORMAL`, where a commit only
 * appends to the log. The worker's PASSIVE passes sync the log, copy it, and sync the main file.
 * They never wait on the writer or block it.
 *
 * NORMAL cannot corrupt the database, and nothing is lost when the process crashes or is killed.
 * After an OS crash or power loss, commits since the last pass can roll back. A pass follows
 * new writes within `MAX_PASS_DELAY_MS`. A reader still on an older snapshot can hold a pass
 * back until it finishes.
 *
 * The worker copies what the writer already committed and writes no rows, so the daemon is
 * still the only database writer. If the worker cannot start or dies, the writer returns to
 * SQLite's defaults: FULL commits and inline checkpoints.
 */

/** SQLite's own auto-checkpoint size in pages. The pass interval adapts toward this many new frames. */
export const WAL_CHECKPOINT_TARGET_FRAMES = 1000;
/**
 * The writer's own auto-checkpoint, kept only to bound the log's size on disk. The log restarts
 * from its beginning only when a write begins after a checkpoint has copied all of it. A pass
 * always trails the commits made while it ran, so an uninterrupted burst keeps the log growing
 * until the writer pauses for longer than a pass. That includes a burst with no turn of the event
 * loop in which anything could be asked of the writer. Past this many frames, about 250 MiB at
 * the default page size, the committing write copies what the worker has not copied yet. The
 * next write then restarts the log.
 *
 * That copy is the inline checkpoint this module exists to avoid, and on a slow disk it took over
 * a second: the uncopied remainder is large exactly when the worker is behind. So the threshold
 * sits well above any ordinary burst, which ends long before it. A long log costs readers little,
 * since each lookup goes through the log's hash index.
 */
export const WAL_BACKSTOP_FRAMES = 64 * WAL_CHECKPOINT_TARGET_FRAMES;
/** What a restarted log is cut back to, so one long burst does not leave a large file behind. */
const JOURNAL_SIZE_LIMIT_BYTES = 16 * 1024 * 1024;
const MIN_PASS_DELAY_MS = 50;
const MAX_PASS_DELAY_MS = 1000;
/** How long `close` waits for an in-flight pass to finish before abandoning the worker. */
const CLOSE_WAIT_MS = 10_000;

export type WalCheckpointMode = "worker" | "inline";

export interface WalCheckpointer {
  /** Settles once the worker is checkpointing, or once the writer is back to inline checkpoints. */
  readonly mode: Promise<WalCheckpointMode>;
  /**
   * Closes the worker's connection before returning, so the caller's connection is the last
   * one open, as it was before this worker existed. Closing that connection then checkpoints
   * the log and removes it.
   */
  close(): void;
}

/** What the checkpointer needs of its thread, so a test can stand in for the worker. */
export interface CheckpointThread {
  postMessage(message: "close"): void;
  terminate(): Promise<number>;
  unref(): void;
  on(event: "error", listener: (error: Error) => void): unknown;
  once(event: "message", listener: (message: unknown) => void): unknown;
  once(event: "exit", listener: (code: number) => void): unknown;
}

export interface CheckpointWorkerData {
  path: string;
  /** One Int32 the worker sets once its connection is closed. */
  closed: SharedArrayBuffer;
  minDelayMs: number;
  maxDelayMs: number;
  targetFrames: number;
}

function spawnCheckpointWorker(workerData: CheckpointWorkerData): CheckpointThread {
  return new Worker(new URL("./wal-checkpoint-worker.mjs", import.meta.url), { workerData, execArgv: [] });
}

export function startWalCheckpointer(
  db: DatabaseSync,
  spawn = spawnCheckpointWorker,
  backstopFrames = WAL_BACKSTOP_FRAMES,
): WalCheckpointer {
  const path = db.location();
  if (!path) return { mode: Promise.resolve("inline"), close() {} };
  const closed = new SharedArrayBuffer(4);
  let settle!: (mode: WalCheckpointMode) => void;
  const mode = new Promise<WalCheckpointMode>(resolve => { settle = resolve; });
  let closing = false;
  let stopped = false;
  const inline = (reason: string) => {
    settle("inline");
    if (stopped) return;
    stopped = true;
    if (closing || !db.isOpen) return;
    db.exec(`PRAGMA synchronous = FULL; PRAGMA wal_autocheckpoint = ${WAL_CHECKPOINT_TARGET_FRAMES}`);
    console.error(`[sqlite] checkpoint worker failed; checkpointing inline: ${reason}`);
  };
  let worker: CheckpointThread;
  try {
    worker = spawn({ path, closed, minDelayMs: MIN_PASS_DELAY_MS, maxDelayMs: MAX_PASS_DELAY_MS,
      targetFrames: WAL_CHECKPOINT_TARGET_FRAMES });
  } catch (error) {
    inline(error instanceof Error ? error.message : String(error));
    return { mode, close() {} };
  }
  db.exec(`PRAGMA wal_autocheckpoint = ${backstopFrames}; PRAGMA synchronous = NORMAL;
    PRAGMA journal_size_limit = ${JOURNAL_SIZE_LIMIT_BYTES}`);
  worker.once("message", message => { if (message === "ready") settle("worker"); });
  worker.on("error", error => inline(error.message));
  worker.once("exit", code => inline(`worker exited with code ${code}`));
  worker.unref();
  return {
    mode,
    close() {
      if (closing) return;
      closing = true;
      if (stopped) return;
      worker.postMessage("close");
      // The worker runs on its own thread, so it answers while this one waits.
      if (Atomics.wait(new Int32Array(closed), 0, 0, CLOSE_WAIT_MS) === "timed-out") void worker.terminate();
    },
  };
}
