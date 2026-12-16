// Source checkout only. The server build bundles read-worker.ts directly.
import { register } from "tsx/esm/api";
register();
await import("./read-worker.ts");
