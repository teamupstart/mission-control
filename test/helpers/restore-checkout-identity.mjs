import { lstatSync, renameSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";

const { checkout } = workerData;
renameSync(checkout, checkout + ".replacement");
renameSync(checkout + ".saved", checkout);
const { dev, ino } = lstatSync(checkout, { bigint: true });
parentPort.postMessage({ dev, ino });
