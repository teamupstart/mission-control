import { closeSync, constants, openSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { workerData } from "node:worker_threads";

const fifo = join(workerData.checkout, "deps/Checkout/stalled-fifo");
writeFileSync(fifo + ".opening", "");
const reader = openSync(fifo, constants.O_RDONLY);
closeSync(reader);
writeFileSync(fifo + ".released", "");
