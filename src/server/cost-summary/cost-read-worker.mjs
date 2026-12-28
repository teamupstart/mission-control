// Source checkout only. The server build bundles cost-read-worker.ts directly.
import { register } from "tsx/esm/api";
register();
await import("./cost-read-worker.ts");
