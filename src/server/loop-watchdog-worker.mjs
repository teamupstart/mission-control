import { workerData } from "node:worker_threads";
import { runLoopWatchdogWorker } from "./loop-watchdog-capture.ts";

runLoopWatchdogWorker(workerData);
