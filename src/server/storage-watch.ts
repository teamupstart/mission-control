import { Worker } from "node:worker_threads";

const INITIAL_RETRY_MS = 5000;
const STABLE_WORKER_MS = 60_000;

export type WatchState = "off" | "unavailable" | "live";
export interface ChangeEstimate {
  events: number; growthBytes: number; unbasedBytes: number; unbased: boolean; burst: boolean; unsized: boolean;
}
export interface ChangeReport {
  type: "events"; postedAt: number; units: [string, ChangeEstimate][]; containers: string[];
}
export function watcherModeFor(platform: NodeJS.Platform, env: NodeJS.ProcessEnv) {
  if (env.MISSION_STORAGE_WATCH === "off") return "disabled";
  if (env.MISSION_STORAGE_WATCH === "on" || platform === "darwin") return "start";
  return "unsupported";
}

interface WatchThread extends Pick<Worker, "terminate" | "unref" | "postMessage"> {
  on(event: "message", listener: (msg: ChangeReport | {type: "ready"}) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "exit", listener: (code: number) => void): unknown;
}

function startWorker(root: string): WatchThread {
  return new Worker(new URL("./storage-watch-worker.mjs", import.meta.url), {workerData: {root}, execArgv: []});
}

export class StorageWatch {
  state: WatchState = "off";
  private worker?: WatchThread;
  private retry?: NodeJS.Timeout;
  constructor(
    private transition: (state: WatchState) => void,
    private report: (message: ChangeReport) => void,
    private spawn = startWorker,
  ) {}

  private set(state: WatchState) {
    if (state === this.state) return;
    this.state = state;
    this.transition(state);
  }

  start(root: string) {
    const mode = watcherModeFor(process.platform, process.env);
    if (mode === "disabled") return;
    this.set("unavailable");
    if (mode === "unsupported") return;
    let delay = INITIAL_RETRY_MS;
    const restart = (reason: unknown) => {
      console.warn("[mission-control] storage watcher failed:", reason);
      this.set("unavailable");
      this.retry = setTimeout(launch, delay);
      this.retry.unref();
      delay = Math.min(300_000, delay * 2);
    };
    const launch = () => {
      let worker: WatchThread;
      try { worker = this.spawn(root); }
      catch (error) { restart(error); return; }
      this.worker = worker;
      let readyAt: number | undefined;
      worker.on("message", (msg: ChangeReport | {type: "ready"}) => {
        if (worker !== this.worker) return;
        if (msg.type === "ready") {
          readyAt ??= performance.now();
          this.set("live");
        } else this.report(msg);
      });
      let failure: Error | undefined;
      worker.on("error", error => { failure = error; });
      worker.on("exit", code => {
        if (worker !== this.worker) return;
        this.worker = undefined;
        if (readyAt !== undefined && performance.now() - readyAt >= STABLE_WORKER_MS) delay = INITIAL_RETRY_MS;
        restart(failure ?? `worker exited with code ${code}`);
      });
      worker.unref();
    };
    launch();
  }

  walked(key: string, startedAt: number, reason: "measured" | "raised") {
    this.worker?.postMessage({type: "walked", key, startedAt, reason});
  }

  removed(key: string) {
    this.worker?.postMessage({type: "removed", key});
  }

  stop() {
    clearTimeout(this.retry);
    const worker = this.worker;
    this.worker = undefined;
    if (worker) void worker.terminate();
    this.set("off");
  }
}
