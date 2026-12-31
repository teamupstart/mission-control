// The rows the inbox reads of a V1 run. They come from V1's own tables, so they live with V1, and the
// inbox asks for them through the router. V2's come from `workflow-v2.ts`.
export { reviewerFailureClass, reviewerRowsFor, runChecksFor } from "../workflows/round-rows.ts";
